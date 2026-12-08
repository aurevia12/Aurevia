import {NextAuthOptions} from 'next-auth';
import CredentialsProvider from 'next-auth/providers/credentials';
import {createHash,randomUUID} from 'node:crypto';
import {isIP} from 'node:net';
import type {IncomingHttpHeaders} from 'node:http';
import bcrypt from 'bcryptjs';
import {NotificationType,Prisma,Role,UserStatus} from '@prisma/client';
import {db} from '@/lib/db';
import {createNotification} from '@/lib/notifications';
import {RateLimitError,rateLimit} from '@/lib/rate-limit';
import {matchesConfiguredAdminIdentity,matchesConfiguredAdminPassword,resolveCredentialLookup} from '@/lib/credential-lookup';
import {getServerConfiguration} from '@/lib/config/env';
import {AUTH_SESSION_MAX_AGE_SECONDS,getAuthSessionMaxAge,isAuthSessionExpired} from '@/lib/auth-session';
import {hashSessionId} from '@/lib/security';
import {clearPersistentRateLimit,persistentRateLimit} from '@/lib/security-rate-limit';
import {verifyWebAuthnAuthentication} from '@/lib/webauthn';

function headerValue(value:string|string[]|undefined){return Array.isArray(value)?value[0]||'':value||''}
function sessionDeviceLabel(userAgent:string|null){
  if(!userAgent)return 'Unknown device';
  const browser=/Edg\//.test(userAgent)?'Edge':/Firefox\//.test(userAgent)?'Firefox':/Chrome\//.test(userAgent)?'Chrome':/Safari\//.test(userAgent)?'Safari':'Browser';
  const platform=/iPhone|iPad/.test(userAgent)?'iOS':/Android/.test(userAgent)?'Android':/Windows/.test(userAgent)?'Windows':/Mac OS/.test(userAgent)?'macOS':/Linux/.test(userAgent)?'Linux':'Device';
  return `${browser} on ${platform}`;
}
function auditClientIp(headers:IncomingHttpHeaders){
  const forwarded=headerValue(headers['x-forwarded-for']).split(',').at(-1)?.trim();
  const real=headerValue(headers['x-real-ip']).trim();
  const candidate=forwarded&&isIP(forwarded)?forwarded:real&&isIP(real)?real:'';
  return candidate||null;
}
function safeAuditError(error:unknown){
  const code=error&&typeof error==='object'&&'code' in error?String(error.code):'';
  return /^[A-Z0-9_]{2,32}$/.test(code)?code:error instanceof Error?error.name:'UnknownError';
}
const AUTH_SESSION_VALIDATION_TIMEOUT_MS=5_000;
const AUTH_SESSION_DATABASE_GRACE_MS=60_000;
const AUTH_SESSION_QUERY_COALESCE_TTL_MS=30_000;
type AuthDatabaseQueryTiming={operation:string;durationMs:number};
type AuthDatabaseMetrics={waitMs:number;queryCount:number;queries:AuthDatabaseQueryTiming[]};
type AuthCurrentUser={
  id:string;
  name:string|null;
  email:string;
  role:Role;
  status:UserStatus;
  accountMode:'DEMO'|'REAL';
  activeSessionId:string|null;
  activeSessionUpdatedAt:Date|null;
};
type AuthSessionValidationRow=AuthCurrentUser&{
  securitySessionId:string|null;
  securitySessionLastActivityAt:Date|null;
};
const pendingAuthSessionValidations=new Map<string,Promise<AuthSessionValidationRow[]>>();
async function withAuthDatabaseTimeout<T>(operation:()=>Promise<T>,operationName:string,startedAt:number,metrics:AuthDatabaseMetrics){
  const remaining=AUTH_SESSION_VALIDATION_TIMEOUT_MS-(performance.now()-startedAt);
  if(remaining<=0)throw new Error('AUTH_SESSION_VALIDATION_TIMEOUT');
  const queryStartedAt=performance.now();
  let timeout:ReturnType<typeof setTimeout>|undefined;
  metrics.queryCount++;
  try{
    return await Promise.race([
      operation(),
      new Promise<never>((_,reject)=>{
        timeout=setTimeout(()=>reject(new Error('AUTH_SESSION_VALIDATION_TIMEOUT')),remaining);
      }),
    ]);
  }finally{
    if(timeout!==undefined)clearTimeout(timeout);
    const durationMs=performance.now()-queryStartedAt;
    metrics.waitMs+=durationMs;
    metrics.queries.push({operation:operationName,durationMs:Math.round(durationMs)});
  }
}
function hasPrismaCode(error:unknown,code:string){
  return !!error&&typeof error==='object'&&'code' in error&&error.code===code;
}
function isPrismaSchemaMismatch(error:unknown){
  if(hasPrismaCode(error,'P2021')||hasPrismaCode(error,'P2022'))return true;
  if(!hasPrismaCode(error,'P2010'))return false;
  const meta=error&&typeof error==='object'&&'meta' in error?error.meta:null;
  if(!meta||typeof meta!=='object'||!('code' in meta))return false;
  return meta.code==='42P01'||meta.code==='42703';
}
function authFailureCategory(error:unknown){
  const code=error&&typeof error==='object'&&'code' in error?String(error.code):'';
  if(['P2021','P2022'].includes(code))return 'DATABASE_SCHEMA_MISMATCH';
  if(['P1001','P1002','P1017','P2024'].includes(code))return 'DATABASE_UNAVAILABLE';
  if(error instanceof Error&&error.message==='AUTH_SESSION_VALIDATION_TIMEOUT')return 'DATABASE_TIMEOUT';
  return 'AUTHENTICATION_DEPENDENCY_FAILURE';
}
function canUseDatabaseGrace(error:unknown,token:{id?:unknown;role?:unknown;sessionId?:unknown;authValidatedAt?:unknown}){
  const transient=(
    (error instanceof Error&&error.message==='AUTH_SESSION_VALIDATION_TIMEOUT')
    ||hasPrismaCode(error,'P1001')
    ||hasPrismaCode(error,'P1002')
    ||hasPrismaCode(error,'P1017')
    ||hasPrismaCode(error,'P2024')
  );
  const validatedAt=token.authValidatedAt;
  return transient&&typeof token.id==='string'&&token.id.length>0
    &&(token.role==='USER'||token.role==='ADMIN'||token.role==='REVIEWER')
    &&typeof token.sessionId==='string'&&token.sessionId.length>0
    &&typeof validatedAt==='number'&&Date.now()>=validatedAt&&Date.now()-validatedAt<=AUTH_SESSION_DATABASE_GRACE_MS;
}
function getSessionValidationRows(userId:string,sessionId:unknown,startedAt:number,metrics:AuthDatabaseMetrics){
  const sessionHash=typeof sessionId==='string'?hashSessionId(sessionId):null;
  const key=`${userId}:${sessionHash??'missing'}`;
  const existing=pendingAuthSessionValidations.get(key);
  if(existing)return withAuthDatabaseTimeout(()=>existing,'session_state_and_security_validation',startedAt,metrics);

  const pending=db.$queryRaw<AuthSessionValidationRow[]>(Prisma.sql`
      SELECT
        u."id",
        u."name",
        u."email",
        u."role",
        u."status",
        u."accountMode",
        u."activeSessionId",
        u."activeSessionUpdatedAt",
        s."id" AS "securitySessionId",
        s."lastActivityAt" AS "securitySessionLastActivityAt"
      FROM "User" AS u
      LEFT JOIN "SecuritySession" AS s
        ON s."userId" = u."id"
        AND s."sessionHash" = ${sessionHash}
        AND s."revokedAt" IS NULL
        AND s."expiresAt" > ${new Date()}
      WHERE u."id" = ${userId}
      LIMIT 1
    `);
  pendingAuthSessionValidations.set(key,pending);
  const pendingExpiry=setTimeout(()=>{
    if(pendingAuthSessionValidations.get(key)===pending)pendingAuthSessionValidations.delete(key);
  },AUTH_SESSION_QUERY_COALESCE_TTL_MS);
  pendingExpiry.unref();
  void pending.then(
    ()=>{
      clearTimeout(pendingExpiry);
      if(pendingAuthSessionValidations.get(key)===pending)pendingAuthSessionValidations.delete(key);
    },
    ()=>{
      clearTimeout(pendingExpiry);
      if(pendingAuthSessionValidations.get(key)===pending)pendingAuthSessionValidations.delete(key);
    },
  );
  return withAuthDatabaseTimeout(()=>pending,'session_state_and_security_validation',startedAt,metrics);
}
const credentialUserSelect={
  id:true,
  email:true,
  name:true,
  passwordHash:true,
  role:true,
  accountMode:true,
  status:true,
} satisfies Prisma.UserSelect;
const passwordCredentialSelect={
  ...credentialUserSelect,
  twoFactorEnabled:true,
  totpSecretEncrypted:true,
  lastTotpCounter:true,
} satisfies Prisma.UserSelect;
export const authOptions:NextAuthOptions={
  useSecureCookies:process.env.NODE_ENV==='production',
  session:{strategy:'jwt',maxAge:AUTH_SESSION_MAX_AGE_SECONDS},
  jwt:{maxAge:AUTH_SESSION_MAX_AGE_SECONDS},
  pages:{signIn:'/login'},
  providers:[CredentialsProvider({
    name:'credentials',
    credentials:{
      email:{label:'Email',type:'email'},
      username:{label:'Username',type:'text'},
      password:{label:'Password',type:'password'},
      adminLogin:{label:'Administrator sign-in',type:'text'},
		webauthnAssertion:{label:'WebAuthn assertion',type:'text'},
		rememberDevice:{label:'Keep me signed in on this device',type:'text'},
    },
    async authorize(c,request){
      const referenceId=randomUUID();
      const password=c?.password;
      const webauthnAssertion=c?.webauthnAssertion;
      const rememberDevice=c?.rememberDevice==='true';
      const sessionMaxAgeSeconds=getAuthSessionMaxAge(rememberDevice);
      if(!password&&!webauthnAssertion)return null;
      if(webauthnAssertion){
        const username=(c?.username||c?.email||'').trim();
        if(!username)return null;
        const assertion=JSON.parse(webauthnAssertion);
        const webauthnResult=await verifyWebAuthnAuthentication({assertion,identifier:username});
        if(!webauthnResult)return null;
        const user=await db.user.findUnique({where:{id:webauthnResult.userId},select:credentialUserSelect});
        if(!user||user.status!=='ACTIVE')return null;
        const sessionId=randomUUID();
        const now=new Date();
        const headers=request.headers as IncomingHttpHeaders|undefined;
        const userAgent=(headers?headerValue(headers['user-agent']):'').replace(/[\u0000-\u001f\u007f]/g,'').slice(0,500)||null;
        try{
          await db.securitySession.create({
            data:{
              userId:user.id,
              sessionHash:hashSessionId(sessionId),
              deviceLabel:sessionDeviceLabel(userAgent),
              userAgent,
              expiresAt:new Date(now.getTime()+sessionMaxAgeSeconds*1000),
            },
            select:{id:true},
          });
        }catch(error){
          if(!isPrismaSchemaMismatch(error))throw error;
          const legacySession=await db.user.updateMany({
            where:{id:user.id},
            data:{activeSessionId:sessionId,activeSessionUpdatedAt:now},
          });
          if(legacySession.count!==1)throw error;
        }
        await db.auditLog.create({
          data:{
            actorId:user.id,
            action:'LOGIN_SUCCESS',
            entity:'LOGIN',
            entityId:user.id,
            metadata:{status:'SUCCESS',authMethod:'webauthn'},
          },
        });
        return {id:user.id,email:user.email,name:user.name,role:user.role,accountMode:user.accountMode,sessionId,rememberDevice};
      }
      const username=(c?.username||'').trim();
      const email=(c?.email||username).trim().toLowerCase();
      const passwordForAuthentication=typeof c?.password==='string'?c.password:'';
      const headers=request.headers as IncomingHttpHeaders|undefined;
      const ipAddress=headers?auditClientIp(headers):null;
      const userAgent=(headers?headerValue(headers['user-agent']):'').replace(/[\u0000-\u001f\u007f]/g,'').slice(0,500)||null;
      const identifierHash=createHash('sha256').update(email||username||'unknown').digest('hex');
      const writeLoginAudit=async(status:'SUCCESS'|'FAILED',userId?:string,sessionId?:string,reason?:string)=>{
        try{
          await db.auditLog.create({data:{
            actorId:userId||null,
            action:`LOGIN_${status}`,
            entity:'LOGIN',
            entityId:userId||identifierHash,
            metadata:{status,authMethod:'credentials',clientIp:ipAddress,userAgent,sessionRef:sessionId?createHash('sha256').update(sessionId).digest('hex').slice(0,24):null,reason:reason||null},
          }});
        }catch(error){console.warn(`Login audit write failed (${safeAuditError(error)}).`)}
      };
      const ipAttemptKey=`credential-login:${ipAddress||'unknown'}`;
      const serverConfig=getServerConfiguration();
      const authConfig=serverConfig.auth;
      const {isAdminUsername,lookupEmail}=resolveCredentialLookup(username,email,authConfig.adminUsername,authConfig.adminEmail,c?.adminLogin==='true');
      if(!lookupEmail){await writeLoginAudit('FAILED',undefined,undefined,'MISSING_IDENTIFIER');return null;}
      try{
      let u=await db.user.findFirst({where:{email:{equals:lookupEmail,mode:'insensitive'}},select:passwordCredentialSelect});
      if((!u||u.role!==Role.ADMIN)&&c?.adminLogin==='true'&&authConfig.adminUsername&&authConfig.adminEmail&&authConfig.adminPassword?.length>=12&&matchesConfiguredAdminIdentity(username,email,authConfig.adminUsername,authConfig.adminEmail)&&matchesConfiguredAdminPassword(passwordForAuthentication,authConfig.adminPassword)){
        const configuredEmail=authConfig.adminEmail.trim().toLowerCase();
        const passwordHash=await bcrypt.hash(authConfig.adminPassword,12);
        u=await db.$transaction(async tx=>{
          const account=await tx.user.findUnique({where:{email:configuredEmail},select:passwordCredentialSelect});
          const existingAdmin=await tx.user.findFirst({where:{role:Role.ADMIN},select:{id:true,email:true}});
          if(existingAdmin){
            if(account&&account.id===existingAdmin.id&&account.role===Role.ADMIN)return account;
            return null;
          }
          if(account){
            if(account.role!==Role.USER)return null;
            return tx.user.update({where:{id:account.id},data:{passwordHash,name:authConfig.adminUsername!.trim(),role:Role.ADMIN,status:UserStatus.ACTIVE},select:passwordCredentialSelect});
          }
          return tx.user.create({data:{email:configuredEmail,passwordHash,name:authConfig.adminUsername!.trim(),role:Role.ADMIN,status:UserStatus.ACTIVE},select:passwordCredentialSelect});
        },{isolationLevel:Prisma.TransactionIsolationLevel.Serializable});
      }
      if(!u||u.status!=='ACTIVE'){
        try{rateLimit(ipAttemptKey,20,15*60_000)}catch{
          await writeLoginAudit('FAILED',u?.id,undefined,'RATE_LIMITED');
          return null;
        }
        await writeLoginAudit('FAILED',u?.id,undefined,!u?'ACCOUNT_NOT_FOUND':'ACCOUNT_INACTIVE');
        return null;
      }
      const authenticatedUser=u;
      const accountAttemptKey=`credential-login-account:${authenticatedUser.id}`;
      const usesConfiguredAdminPassword=authenticatedUser.role===Role.ADMIN&&!!authConfig.adminEmail&&lookupEmail.toLowerCase()===authConfig.adminEmail.toLowerCase();
      const ok=usesConfiguredAdminPassword
        ?matchesConfiguredAdminPassword(passwordForAuthentication,authConfig.adminPassword)
        :await bcrypt.compare(passwordForAuthentication,authenticatedUser.passwordHash);
      if(!ok){
        try{
          rateLimit(ipAttemptKey,20,15*60_000);
          await persistentRateLimit(accountAttemptKey,12,15*60_000);
        }catch(error){
          if(!(error instanceof RateLimitError))throw error;
          await writeLoginAudit('FAILED',authenticatedUser.id,undefined,'RATE_LIMITED');
          try{await createNotification(db,{userId:authenticatedUser.id,type:NotificationType.SECURITY,title:'Suspicious sign-in attempts',message:'Repeated unsuccessful sign-in attempts were detected. If you do not recognize this activity, change your password and review active sessions.',dedupeKey:`security:${authenticatedUser.id}:login-rate-limited:${Math.floor(Date.now()/900_000)}`,actionUrl:'/settings#security'});}catch{console.warn('Unable to persist authentication security notification.')}
          return null;
        }
        await writeLoginAudit('FAILED',authenticatedUser.id,undefined,'INVALID_CREDENTIALS');
        return null;
      }
      if(isAdminUsername&&authenticatedUser.role!=='ADMIN'&&authenticatedUser.role!=='REVIEWER'){await writeLoginAudit('FAILED',authenticatedUser.id,undefined,'ADMIN_ROLE_REQUIRED');return null;}
      const now=new Date();
      try{
        await clearPersistentRateLimit(accountAttemptKey);
      }catch(error){
        if(!isPrismaSchemaMismatch(error))throw error;
        console.warn('[auth] Persistent sign-in rate-limit storage is unavailable; continuing with valid credentials.',{
          referenceId,
          errorCode:hasPrismaCode(error,'P2021')?'P2021':'P2022',
        });
      }
      const sessionId=randomUUID();
      const label=sessionDeviceLabel(userAgent);
      try{
        await db.securitySession.create({data:{userId:authenticatedUser.id,sessionHash:hashSessionId(sessionId),deviceLabel:label,userAgent,expiresAt:new Date(now.getTime()+sessionMaxAgeSeconds*1000)},select:{id:true}});
      }catch(error){
        if(!isPrismaSchemaMismatch(error))throw error;
        const legacySession=await db.user.updateMany({where:{id:authenticatedUser.id},data:{activeSessionId:sessionId,activeSessionUpdatedAt:now}});
        if(legacySession.count!==1)throw error;
        console.warn('[auth] Security-session storage is unavailable; using legacy single-session storage.',{
          referenceId,
          errorCode:hasPrismaCode(error,'P2021')?'P2021':'P2022',
        });
      }
      await writeLoginAudit('SUCCESS',authenticatedUser.id,sessionId);
      return {id:authenticatedUser.id,email:authenticatedUser.email,name:authenticatedUser.name,role:authenticatedUser.role,accountMode:authenticatedUser.accountMode,sessionId,rememberDevice};
      }catch(error){
        const code=error&&typeof error==='object'&&'code' in error?String(error.code):'';
        console.error('[auth] Credential authorization failed.',{
          referenceId,
          category:authFailureCategory(error),
          errorName:error instanceof Error?error.name:'UnknownError',
          ...(/^[A-Z0-9_]{2,32}$/.test(code)?{errorCode:code}:{}),
        });
        throw new Error(`AUTHENTICATION_SERVICE_UNAVAILABLE:${referenceId}`);
      }
    }
  })],
  callbacks:{
    async jwt({token,user,trigger}){
      if(user){token.id=user.id;token.name=user.name;token.email=user.email;token.role=user.role;token.accountMode=user.accountMode;token.sessionId=user.sessionId;token.rememberDevice=user.rememberDevice===true;token.authValidatedAt=Date.now();}
      if(!token.id)return token;
      const sessionMaxAgeSeconds=getAuthSessionMaxAge(token.rememberDevice===true);
      const startedAt=performance.now();
      const metrics:AuthDatabaseMetrics={waitMs:0,queryCount:0,queries:[]};
      try{
        if(trigger==='update'&&typeof token.sessionId==='string'){
          const currentHash=hashSessionId(token.sessionId);
          try{
            const pending=await withAuthDatabaseTimeout(()=>db.securitySession.findFirst({where:{userId:String(token.id),sessionHash:currentHash,revokedAt:null,rotationRequired:true,expiresAt:{gt:new Date()}},select:{id:true}}),'session_rotation_check',startedAt,metrics);
            if(pending){
              const rotatedId=randomUUID();
              await withAuthDatabaseTimeout(()=>db.securitySession.update({where:{id:pending.id},data:{sessionHash:hashSessionId(rotatedId),rotationRequired:false,reauthenticatedAt:new Date()}}),'session_rotation_update',startedAt,metrics);
              token.sessionId=rotatedId;
            }
          }catch(error){
            if(!isPrismaSchemaMismatch(error))throw error;
            const rotatedId=randomUUID();
            const result=await withAuthDatabaseTimeout(()=>db.user.updateMany({where:{id:String(token.id),activeSessionId:token.sessionId},data:{activeSessionId:rotatedId,activeSessionUpdatedAt:new Date()}}),'legacy_session_rotation_update',startedAt,metrics);
            if(result.count===1)token.sessionId=rotatedId;
          }
        }

        let current:AuthCurrentUser|null=null;
        let activeSession: {id:string;lastActivityAt:Date}|null=null;
        let usesLegacySession=false;
        try{
          const [row]=await getSessionValidationRows(String(token.id),token.sessionId,startedAt,metrics);
          current=row??null;
          if(row?.securitySessionId&&row.securitySessionLastActivityAt){
            activeSession={id:row.securitySessionId,lastActivityAt:row.securitySessionLastActivityAt};
          }
        }catch(error){
          if(!isPrismaSchemaMismatch(error))throw error;
          usesLegacySession=true;
          current=await withAuthDatabaseTimeout(
            ()=>db.user.findUnique({
              where:{id:String(token.id)},
              select:{id:true,name:true,email:true,role:true,status:true,accountMode:true,activeSessionId:true,activeSessionUpdatedAt:true},
            }),
            'legacy_user_session_state',
            startedAt,
            metrics,
          );
          if(current&&current.activeSessionId===token.sessionId&&!isAuthSessionExpired(current.activeSessionUpdatedAt,Date.now(),sessionMaxAgeSeconds)){
            activeSession={id:'legacy-session',lastActivityAt:current.activeSessionUpdatedAt!};
          }
        }
        if(!activeSession&&current&&current.activeSessionId&&current.activeSessionId===token.sessionId&&!isAuthSessionExpired(current.activeSessionUpdatedAt,Date.now(),sessionMaxAgeSeconds)){
          const oldTimestamp=current.activeSessionUpdatedAt!;
          try{
            activeSession=await withAuthDatabaseTimeout(()=>db.securitySession.create({data:{userId:String(token.id),sessionHash:hashSessionId(token.sessionId!),createdAt:oldTimestamp,lastActivityAt:oldTimestamp,expiresAt:new Date(oldTimestamp.getTime()+sessionMaxAgeSeconds*1000)},select:{id:true,lastActivityAt:true}}),'legacy_session_migration',startedAt,metrics);
          }catch(error){
            if(isPrismaSchemaMismatch(error)){
              usesLegacySession=true;
              activeSession={id:'legacy-session',lastActivityAt:oldTimestamp};
            }else{
              if(!(error instanceof Prisma.PrismaClientKnownRequestError&&error.code==='P2002'))throw error;
              activeSession=await withAuthDatabaseTimeout(()=>db.securitySession.findFirst({where:{userId:String(token.id),sessionHash:hashSessionId(token.sessionId!),revokedAt:null,expiresAt:{gt:new Date()}},select:{id:true,lastActivityAt:true}}),'security_session_revalidation',startedAt,metrics);
            }
          }
        }
        if(!current||current.status!=='ACTIVE'||!activeSession){token.id='';token.name=null;token.email=null;token.role=undefined;token.accountMode=undefined;token.sessionId=undefined;token.authValidatedAt=undefined;}
        else{
          if(Date.now()-activeSession.lastActivityAt.getTime()>5*60_000){
            const renewedAt=new Date();
            const renewal=usesLegacySession
              ?await withAuthDatabaseTimeout(()=>db.user.updateMany({
                where:{id:String(token.id),activeSessionId:token.sessionId},
                data:{activeSessionUpdatedAt:renewedAt},
              }),'legacy_session_activity_refresh',startedAt,metrics)
              :await withAuthDatabaseTimeout(()=>db.securitySession.updateMany({
                where:{id:activeSession!.id,revokedAt:null,expiresAt:{gt:renewedAt}},
                data:{lastActivityAt:renewedAt,expiresAt:new Date(renewedAt.getTime()+sessionMaxAgeSeconds*1000)},
              }),'session_activity_refresh',startedAt,metrics);
            if(renewal.count!==1){
              token.id='';
              token.name=null;
              token.email=null;
              token.role=undefined;
              token.accountMode=undefined;
              token.sessionId=undefined;
              token.authValidatedAt=undefined;
              return token;
            }
          }
          token.name=current.name;token.email=current.email;token.role=current.role;token.accountMode=current.accountMode;token.authValidatedAt=Date.now();
        }
      }catch(error){
        const code=error&&typeof error==='object'&&'code' in error?String(error.code):'';
        const databaseGrace=canUseDatabaseGrace(error,token);
        console.warn(databaseGrace?'[auth] Session validation temporarily using recent database validation.':'[auth] Session validation failed closed.',{
          durationMs:Math.round(performance.now()-startedAt),
          databaseWaitMs:Math.round(metrics.waitMs),
          databaseQueryCount:metrics.queryCount,
          databaseQueries:metrics.queries,
          category:authFailureCategory(error),
          ...(databaseGrace?{gracePeriodMs:AUTH_SESSION_DATABASE_GRACE_MS}:{}),
          errorName:error instanceof Error?error.name:'UnknownError',
          ...(/^[A-Z0-9_]{2,32}$/.test(code)?{errorCode:code}:{}),
        });
        if(databaseGrace)return token;
        token.id='';
        token.name=null;
        token.email=null;
        token.role=undefined;
        token.accountMode=undefined;
        token.sessionId=undefined;
        token.authValidatedAt=undefined;
        return token;
      }
      console.info('[auth] Session validation timing.',{
        durationMs:Math.round(performance.now()-startedAt),
        databaseWaitMs:Math.round(metrics.waitMs),
        databaseQueryCount:metrics.queryCount,
        databaseQueries:metrics.queries,
        authenticated:Boolean(token.id),
      });
      return token;
    },
    async session({session,token}){if(session.user){session.user.id=String(token.id||'');session.user.name=typeof token.name==='string'?token.name:null;session.user.email=typeof token.email==='string'?token.email:null;session.user.role=token.role as 'USER'|'ADMIN'|'REVIEWER';session.user.accountMode=token.accountMode as 'DEMO'|'REAL';const sessionHash=typeof token.sessionId==='string'?hashSessionId(token.sessionId):'';session.user.sessionId=sessionHash.slice(0,12);session.user.sessionHash=sessionHash;}return session}
  },
  events:{
    async signIn({user}){
      if(!user.id)return;
      const bucket=Math.floor(Date.now()/300_000);
      try{
        await createNotification(db,{userId:user.id,type:NotificationType.SECURITY,title:'New sign-in',message:'A successful sign-in to your Aurevia Exchange account was recorded.',dedupeKey:`security:${user.id}:signin:${bucket}`,actionUrl:'/settings#security'});
      }catch{
        console.warn('Unable to persist sign-in notification.');
      }
    },
    async signOut(message){
      const token='token' in message?message.token:undefined;
      const userId=token?.id||token?.sub;
      const sessionId=typeof token?.sessionId==='string'?token.sessionId:null;
      if(!userId)return;
      if(sessionId){
        try{
          await db.securitySession.updateMany({where:{userId:String(userId),sessionHash:hashSessionId(sessionId),revokedAt:null},data:{revokedAt:new Date()}});
        }catch(error){
          if(!isPrismaSchemaMismatch(error))console.warn('Unable to revoke the security session.',{errorCode:safeAuditError(error)});
        }
        try{
          await db.user.updateMany({where:{id:String(userId),activeSessionId:sessionId},data:{activeSessionId:null,activeSessionUpdatedAt:null}});
        }catch(error){console.warn('Unable to clear the active account session.',{errorCode:safeAuditError(error)});}
      }
      try{
        await db.auditLog.create({data:{actorId:String(userId),action:'LOGOUT_SUCCESS',entity:'LOGIN',entityId:String(userId),metadata:{status:'SUCCESS',authMethod:'credentials',sessionRef:sessionId?createHash('sha256').update(sessionId).digest('hex').slice(0,24):null}}});
      }catch{console.warn('Unable to persist logout audit.');}
    }
  },
};