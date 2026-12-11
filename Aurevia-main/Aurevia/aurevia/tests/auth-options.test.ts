import {beforeEach,describe,expect,it,vi} from 'vitest';
import {createHash} from 'node:crypto';
import bcrypt from 'bcryptjs';
import {matchesConfiguredAdminIdentity,matchesConfiguredAdminPassword,resolveCredentialLookup} from '../lib/credential-lookup';
import {AUTH_SESSION_DEFAULT_MAX_AGE_SECONDS,AUTH_SESSION_MAX_AGE_SECONDS,AUTH_SESSION_REMEMBERED_MAX_AGE_SECONDS,getAuthSessionCookieName,getAuthSessionMaxAge,isAuthSessionExpired} from '../lib/auth-session';

const authMocks=vi.hoisted(()=>({
	userFindFirst:vi.fn(),
	userFindUnique:vi.fn(),
	userCreate:vi.fn(),
	userUpdateMany:vi.fn(),
	auditCreate:vi.fn(),
	transaction:vi.fn(),
	consumeSecondFactor:vi.fn(),
	securitySessionFindFirst:vi.fn(),
	securitySessionCreate:vi.fn(),
	securitySessionUpdate:vi.fn(),
	securitySessionUpdateMany:vi.fn(),
	queryRaw:vi.fn(),
	rateLimit:vi.fn(),
	persistentRateLimit:vi.fn(),
	clearPersistentRateLimit:vi.fn(),
	serverAuth:{adminUsername:'administrator',adminEmail:'admin@example.invalid',adminPassword:''},
	akedlyAssertConfigured:vi.fn(()=>{throw new Error('AKEDLY_PROVIDER_UNAVAILABLE')}),
}));

vi.mock('next-auth/providers/credentials',()=>({default:(configuration:unknown)=>configuration}));
vi.mock('@/lib/db',()=>({db:{
	user:{findFirst:authMocks.userFindFirst,findUnique:authMocks.userFindUnique,updateMany:authMocks.userUpdateMany},
	securitySession:{findFirst:authMocks.securitySessionFindFirst,create:authMocks.securitySessionCreate,update:authMocks.securitySessionUpdate,updateMany:authMocks.securitySessionUpdateMany},
	auditLog:{create:authMocks.auditCreate},
	$transaction:authMocks.transaction,
	$queryRaw:authMocks.queryRaw,
}}));
vi.mock('@/lib/notifications',()=>({createNotification:vi.fn()}));
vi.mock('@/lib/security-auth',()=>({consumeSecondFactor:authMocks.consumeSecondFactor}));
vi.mock('@/lib/akedly',()=>({assertAkedlyConfigured:authMocks.akedlyAssertConfigured}));
vi.mock('@/lib/rate-limit',()=>({
	rateLimit:authMocks.rateLimit,
	clearRateLimit:vi.fn(),
	RateLimitError:class extends Error{constructor(){super('RATE_LIMITED')}},
}));
vi.mock('@/lib/security-rate-limit',()=>({
	persistentRateLimit:authMocks.persistentRateLimit,
	clearPersistentRateLimit:authMocks.clearPersistentRateLimit,
}));
vi.mock('@/lib/config/env',()=>({getServerConfiguration:()=>({auth:authMocks.serverAuth})}));

import {authOptions} from '../lib/auth-options';

beforeEach(()=>{
	vi.clearAllMocks();
	authMocks.serverAuth={adminUsername:'administrator',adminEmail:'admin@example.invalid',adminPassword:''};
	authMocks.userUpdateMany.mockResolvedValue({count:1});
	authMocks.userFindUnique.mockResolvedValue(null);
	authMocks.userCreate.mockResolvedValue({
		id:'configured-admin',email:'admin@example.invalid',name:'administrator',
		role:'ADMIN',accountMode:'DEMO',status:'ACTIVE',twoFactorEnabled:false,
		totpSecretEncrypted:null,lastTotpCounter:null,
	});
	authMocks.auditCreate.mockResolvedValue({});
	authMocks.securitySessionFindFirst.mockResolvedValue(null);
	authMocks.securitySessionCreate.mockResolvedValue({});
	authMocks.securitySessionUpdate.mockResolvedValue({});
	authMocks.securitySessionUpdateMany.mockResolvedValue({count:1});
	authMocks.queryRaw.mockResolvedValue([]);
	authMocks.rateLimit.mockResolvedValue(undefined);
	authMocks.persistentRateLimit.mockResolvedValue(undefined);
	authMocks.clearPersistentRateLimit.mockResolvedValue(undefined);
	authMocks.transaction.mockImplementation(async(operation:(tx:unknown)=>unknown)=>operation({}));
	authMocks.consumeSecondFactor.mockResolvedValue(true);
});

async function authorize(credentials:Record<string,string>){
	const provider=authOptions.providers[0];
	if(typeof provider==='string'||!('authorize' in provider))throw new Error('Credentials provider is unavailable.');
	return provider.authorize(credentials,{headers:{'user-agent':'Unit Test Browser'},query:{},body:{},method:'POST'});
}

describe('auth session expiration',()=>{
  const now=Date.UTC(2026,0,1);

  it('uses the cookie prefix shared by the authentication API and middleware',()=>{
    expect(getAuthSessionCookieName(true)).toBe('__Secure-next-auth.session-token');
    expect(getAuthSessionCookieName(false)).toBe('next-auth.session-token');
  });

  it('uses a long-lived session until logout regardless of the legacy remember-device option',()=>{
    expect(getAuthSessionMaxAge(false)).toBe(AUTH_SESSION_DEFAULT_MAX_AGE_SECONDS);
    expect(getAuthSessionMaxAge(true)).toBe(AUTH_SESSION_REMEMBERED_MAX_AGE_SECONDS);
    expect(AUTH_SESSION_MAX_AGE_SECONDS).toBe(100*365*24*60*60);
    expect(AUTH_SESSION_DEFAULT_MAX_AGE_SECONDS).toBe(AUTH_SESSION_MAX_AGE_SECONDS);
    expect(AUTH_SESSION_REMEMBERED_MAX_AGE_SECONDS).toBe(AUTH_SESSION_MAX_AGE_SECONDS);
    expect(authOptions.session?.maxAge).toBe(AUTH_SESSION_REMEMBERED_MAX_AGE_SECONDS);
    expect(authOptions.jwt?.maxAge).toBe(AUTH_SESSION_REMEMBERED_MAX_AGE_SECONDS);
  });

  it.each([
    {label:'default',maxAge:AUTH_SESSION_DEFAULT_MAX_AGE_SECONDS},
    {label:'remembered device',maxAge:AUTH_SESSION_REMEMBERED_MAX_AGE_SECONDS},
  ])('expires the $label session at its configured limit',({maxAge})=>{
    expect(isAuthSessionExpired(new Date(now-maxAge*1000),now,maxAge)).toBe(true);
    expect(isAuthSessionExpired(new Date(now-maxAge*1000+1),now,maxAge)).toBe(false);
  });

  it('treats a missing session timestamp as stale',()=>{
    expect(isAuthSessionExpired(null,now)).toBe(true);
  });
});

describe('credentials authorization',()=>{
	it.each([
		{rememberDevice:false,maxAge:AUTH_SESSION_DEFAULT_MAX_AGE_SECONDS},
		{rememberDevice:true,maxAge:AUTH_SESSION_REMEMBERED_MAX_AGE_SECONDS},
	])('stores the $maxAge-second session expiry for rememberDevice=$rememberDevice',async({rememberDevice,maxAge})=>{
		const password='CorrectPassword42';
		authMocks.userFindFirst.mockResolvedValue({
			id:'remember-user',email:'remember@example.invalid',name:'Remember User',
			passwordHash:await bcrypt.hash(password,4),role:'USER',accountMode:'DEMO',status:'ACTIVE',
			activeSessionId:null,activeSessionUpdatedAt:null,
		});

		const beforeAuthorization=Date.now();
		await authorize({
			username:'remember@example.invalid',email:'remember@example.invalid',password,
			rememberDevice:String(rememberDevice),
		});

		const expiresAt=authMocks.securitySessionCreate.mock.calls[0][0].data.expiresAt as Date;
		expect(authMocks.securitySessionCreate).toHaveBeenCalledOnce();
		expect(expiresAt.getTime()).toBeGreaterThanOrEqual(beforeAuthorization+maxAge*1000);
		expect(expiresAt.getTime()).toBeLessThanOrEqual(Date.now()+maxAge*1000);
	});

	it.each([
		{label:'username',identifier:'administrator'},
		{label:'email',identifier:'admin@example.invalid'},
	])('provisions and authenticates the configured administrator using its $label',async({identifier})=>{
		const password='StrongAdminPassword123!';
		authMocks.serverAuth={adminUsername:'administrator',adminEmail:'admin@example.invalid',adminPassword:password};
		authMocks.userFindFirst.mockResolvedValue(null);
		authMocks.userFindUnique.mockResolvedValue(null);
		authMocks.transaction.mockImplementation(async(operation:(tx:unknown)=>unknown)=>operation({
			user:{
				findUnique:authMocks.userFindUnique,
				findFirst:authMocks.userFindFirst,
				create:authMocks.userCreate,
			},
		}));

		const result=await authorize({
			username:identifier,
			email:identifier,
			password,
			adminLogin:'true',
		});

		expect(result).toMatchObject({id:'configured-admin',email:'admin@example.invalid',role:'ADMIN'});
		expect(authMocks.userCreate).toHaveBeenCalledWith({
			data:expect.objectContaining({
				email:'admin@example.invalid',
				name:'administrator',
				role:'ADMIN',
				status:'ACTIVE',
				passwordHash:expect.not.stringMatching(/StrongAdminPassword123!/),
			}),
			select:expect.any(Object),
		});
		expect(authMocks.securitySessionCreate).toHaveBeenCalledOnce();
	});

	it.each(['administrator','admin@example.invalid'])('authenticates the configured administrator using %s and the environment password',async(identifier)=>{
		const password='StrongAdminPassword123!';
		authMocks.serverAuth={adminUsername:'administrator',adminEmail:'admin@example.invalid',adminPassword:password};
		authMocks.userFindFirst.mockResolvedValue({
			id:'configured-admin',email:'admin@example.invalid',name:'Administrator',
			passwordHash:'existing-password-hash',role:'ADMIN',accountMode:'DEMO',status:'ACTIVE',
		});

		const result=await authorize({
			username:identifier,
			email:identifier,
			password,
			adminLogin:'true',
		});

		expect(result).toMatchObject({id:'configured-admin',email:'admin@example.invalid',role:'ADMIN'});
		expect(authMocks.userFindFirst).toHaveBeenCalledWith(expect.objectContaining({
			where:{email:{equals:'admin@example.invalid',mode:'insensitive'}},
		}));
		expect(authMocks.securitySessionCreate).toHaveBeenCalledOnce();
	});

	it('finds legacy accounts case-insensitively while preserving their stored email',async()=>{
		const password='LegacyPassword1';
		authMocks.userFindFirst.mockResolvedValue({
			id:'legacy-user',
			email:'Legacy.User@Example.invalid',
			name:'Legacy User',
			passwordHash:await bcrypt.hash(password,4),
			role:'USER',
			accountMode:'DEMO',
			status:'ACTIVE',
			activeSessionId:null,
			activeSessionUpdatedAt:null,
			twoFactorEnabled:false,
			totpSecretEncrypted:null,
			lastTotpCounter:null,
		});

		const result=await authorize({
			username:'legacy.user@example.invalid',
			email:'legacy.user@example.invalid',
			password,
		});

		expect(authMocks.userFindFirst).toHaveBeenCalledWith({
			where:{email:{equals:'legacy.user@example.invalid',mode:'insensitive'}},
			select:{id:true,email:true,name:true,passwordHash:true,role:true,accountMode:true,status:true,twoFactorEnabled:true,totpSecretEncrypted:true,lastTotpCounter:true},
		});
		expect(result).toMatchObject({id:'legacy-user',email:'Legacy.User@Example.invalid'});
		expect(authMocks.consumeSecondFactor).not.toHaveBeenCalled();
		expect(authMocks.securitySessionCreate).toHaveBeenCalledWith({
			data:expect.objectContaining({
				userId:'legacy-user',
				sessionHash:expect.stringMatching(/^[a-f0-9]{64}$/),
				deviceLabel:'Browser on Device',
				expiresAt:expect.any(Date),
			}),
			select:{id:true},
		});
	});

	it('allows password-only sign-in when authenticator protection is enabled',async()=>{
		const password='LegacyPassword1';
		authMocks.userFindFirst.mockResolvedValue({
			id:'mfa-user',email:'mfa@example.invalid',name:'MFA User',
			passwordHash:await bcrypt.hash(password,4),role:'USER',accountMode:'DEMO',status:'ACTIVE',
			activeSessionId:null,activeSessionUpdatedAt:null,twoFactorEnabled:true,
			totpSecretEncrypted:'encrypted-totp',lastTotpCounter:1n,
		});
		const result=await authorize({username:'mfa@example.invalid',email:'mfa@example.invalid',password});

		expect(result).toMatchObject({id:'mfa-user',email:'mfa@example.invalid'});
		expect(authMocks.consumeSecondFactor).not.toHaveBeenCalled();
		expect(authMocks.securitySessionCreate).toHaveBeenCalledOnce();
	});

	it('allows an ordinary password sign-in when Akedly is unavailable',async()=>{
		const password='CorrectPassword42';
		authMocks.userFindFirst.mockResolvedValue({
			id:'user-1',email:'user@example.invalid',name:'User',
			passwordHash:await bcrypt.hash(password,4),role:'USER',accountMode:'DEMO',status:'ACTIVE',
			activeSessionId:null,activeSessionUpdatedAt:null,
		});

		await expect(authorize({username:'user@example.invalid',email:'user@example.invalid',password})).resolves.toMatchObject({id:'user-1'});
		expect(authMocks.akedlyAssertConfigured).not.toHaveBeenCalled();
		expect(authMocks.securitySessionCreate).toHaveBeenCalledOnce();
	});

	it('allows account sign-in while email and phone verification are pending',async()=>{
		const password='UnverifiedAccountPassword42';
		authMocks.userFindFirst.mockResolvedValue({
			id:'unverified-user',email:'unverified@example.invalid',name:'Unverified User',
			passwordHash:await bcrypt.hash(password,4),role:'USER',accountMode:'DEMO',status:'ACTIVE',
			emailVerifiedAt:null,phoneVerified:false,phoneVerifiedAt:null,
			activeSessionId:null,activeSessionUpdatedAt:null,
		});

		await expect(authorize({
			username:'unverified@example.invalid',email:'unverified@example.invalid',password,
		})).resolves.toMatchObject({id:'unverified-user',email:'unverified@example.invalid'});
		expect(authMocks.securitySessionCreate).toHaveBeenCalledOnce();
	});

	it('authenticates a customer account with its own password even if its email matches the configured admin email',async()=>{
		const password='CustomerPassword42';
		authMocks.serverAuth={adminUsername:'administrator',adminEmail:'admin@example.invalid',adminPassword:'ConfiguredAdminPassword42!'};
		authMocks.userFindFirst.mockResolvedValue({
			id:'customer-1',email:'admin@example.invalid',name:'Customer',
			passwordHash:await bcrypt.hash(password,4),role:'USER',accountMode:'DEMO',status:'ACTIVE',
			activeSessionId:null,activeSessionUpdatedAt:null,
		});

		await expect(authorize({username:'admin@example.invalid',email:'admin@example.invalid',password})).resolves.toMatchObject({
			id:'customer-1',email:'admin@example.invalid',role:'USER',
		});
		expect(authMocks.securitySessionCreate).toHaveBeenCalledOnce();
	});

	it('does not allow a customer account to enter through the dedicated admin sign-in form',async()=>{
		const password='CustomerPassword42';
		authMocks.serverAuth={adminUsername:'administrator',adminEmail:'admin@example.invalid',adminPassword:'ConfiguredAdminPassword42!'};
		authMocks.userFindFirst.mockResolvedValue({
			id:'customer-1',email:'admin@example.invalid',name:'Customer',
			passwordHash:await bcrypt.hash(password,4),role:'USER',accountMode:'DEMO',status:'ACTIVE',
			activeSessionId:null,activeSessionUpdatedAt:null,
		});

		await expect(authorize({
			username:'admin@example.invalid',email:'admin@example.invalid',password,adminLogin:'true',
		})).resolves.toBeNull();
		expect(authMocks.securitySessionCreate).not.toHaveBeenCalled();
	});

	it('accepts a correct password with leading or trailing spaces',async()=>{
		const password=' CorrectPassword42 ';
		authMocks.userFindFirst.mockResolvedValue({
			id:'user-1',email:'user@example.invalid',name:'User',
			passwordHash:await bcrypt.hash(password,4),role:'USER',accountMode:'DEMO',status:'ACTIVE',
			activeSessionId:null,activeSessionUpdatedAt:null,
		});

		await expect(authorize({username:'user@example.invalid',email:'user@example.invalid',password})).resolves.toMatchObject({id:'user-1'});
		expect(authMocks.securitySessionCreate).toHaveBeenCalledOnce();
	});

	it('counts only incorrect passwords toward sign-in rate limits',async()=>{
		authMocks.userFindFirst.mockResolvedValue({
			id:'user-1',email:'user@example.invalid',name:'User',
			passwordHash:await bcrypt.hash('CorrectPassword42',4),role:'USER',accountMode:'DEMO',status:'ACTIVE',
			activeSessionId:null,activeSessionUpdatedAt:null,
		});

		await expect(authorize({username:'user@example.invalid',email:'user@example.invalid',password:'WrongPassword42'})).resolves.toBeNull();

		expect(authMocks.rateLimit).toHaveBeenCalledWith('credential-login:unknown',20,15*60_000);
		expect(authMocks.persistentRateLimit).toHaveBeenCalledWith('credential-login-account:user-1',12,15*60_000);
		expect(authMocks.securitySessionCreate).not.toHaveBeenCalled();
	});

	it('rejects a nonexistent account without creating a session',async()=>{
		authMocks.userFindFirst.mockResolvedValue(null);

		await expect(authorize({
			username:'missing@example.invalid',
			email:'missing@example.invalid',
			password:'CorrectPassword42',
		})).resolves.toBeNull();

		expect(authMocks.securitySessionCreate).not.toHaveBeenCalled();
	});

	it('returns a safe reference for database outages and logs only categorized diagnostics',async()=>{
		const databaseError=Object.assign(new Error('sensitive database exception detail'),{code:'P2022'});
		authMocks.userFindFirst.mockRejectedValue(databaseError);
		const errorLog=vi.spyOn(console,'error').mockImplementation(()=>{});

		try{
			await expect(authorize({
				username:'user@example.invalid',
				email:'user@example.invalid',
				password:'CorrectPassword42',
			})).rejects.toThrow(/^AUTHENTICATION_SERVICE_UNAVAILABLE:[0-9a-f-]{36}$/i);
			expect(errorLog).toHaveBeenCalledWith('[auth] Credential authorization failed.',expect.objectContaining({
				category:'DATABASE_SCHEMA_MISMATCH',
				errorCode:'P2022',
				errorName:'Error',
				referenceId:expect.stringMatching(/^[0-9a-f-]{36}$/i),
			}));
			expect(JSON.stringify(errorLog.mock.calls)).not.toContain('sensitive database exception detail');
		}finally{
			errorLog.mockRestore();
		}
	});

	it.each(['P2021','P2022'])('authenticates against older schemas using the existing single-session fields (%s)',async(errorCode)=>{
		const password='CorrectPassword42';
		const passwordHash=await bcrypt.hash(password,4);
		authMocks.userFindFirst.mockResolvedValue({
			id:'legacy-user',email:'user@example.invalid',name:'User',
			passwordHash,role:'USER',accountMode:'DEMO',status:'ACTIVE',
		});
		authMocks.securitySessionCreate.mockRejectedValue(Object.assign(new Error('outdated security-session schema'),{code:errorCode}));

		const user=await authorize({username:'user@example.invalid',email:'user@example.invalid',password});

		expect(user).toMatchObject({id:'legacy-user',email:'user@example.invalid'});
		expect(authMocks.userUpdateMany).toHaveBeenCalledWith({
			where:{id:'legacy-user'},
			data:{activeSessionId:user?.sessionId,activeSessionUpdatedAt:expect.any(Date)},
		});

		authMocks.userFindUnique.mockResolvedValue({
			name:'User',email:'user@example.invalid',role:'USER',status:'ACTIVE',accountMode:'DEMO',
			activeSessionId:user?.sessionId,activeSessionUpdatedAt:new Date(),
		});
		authMocks.queryRaw.mockRejectedValue(Object.assign(new Error('outdated security-session schema'),{code:errorCode}));
		authMocks.securitySessionFindFirst.mockRejectedValue(Object.assign(new Error('outdated security-session schema'),{code:errorCode}));
		const jwtCallback=authOptions.callbacks?.jwt;
		if(!jwtCallback)throw new Error('JWT callback is unavailable.');
		const token=await jwtCallback({token:{},user} as never);

		expect(token.id).toBe('legacy-user');
		expect(token.sessionId).toBe(user?.sessionId);
	});

	it('allows valid credentials through even if a prior failed attempt exhausted the IP limit',async()=>{
		const password='CorrectPassword42';
		authMocks.rateLimit.mockImplementation(()=>{throw new Error('RATE_LIMITED')});
		authMocks.persistentRateLimit.mockRejectedValue(new Error('RATE_LIMITED'));
		authMocks.userFindFirst.mockResolvedValue({
			id:'user-1',email:'user@example.invalid',name:'User',
			passwordHash:await bcrypt.hash(password,4),role:'USER',accountMode:'DEMO',status:'ACTIVE',
			activeSessionId:null,activeSessionUpdatedAt:null,
		});

		await expect(authorize({username:'user@example.invalid',email:'user@example.invalid',password})).resolves.toMatchObject({id:'user-1'});

		expect(authMocks.rateLimit).not.toHaveBeenCalled();
		expect(authMocks.persistentRateLimit).not.toHaveBeenCalled();
		expect(authMocks.securitySessionCreate).toHaveBeenCalledOnce();
	});
});

describe('database-backed session validation',()=>{
	const jwtCallback=()=>{
		const callback=authOptions.callbacks?.jwt;
		if(!callback)throw new Error('JWT callback is unavailable.');
		return callback;
	};

	it('revalidates a recently validated JWT so revoked sessions are rejected immediately',async()=>{
		authMocks.queryRaw.mockResolvedValue([{
			id:'user-1',
			name:'User',
			email:'user@example.invalid',
			role:'USER',
			status:'ACTIVE',
			accountMode:'DEMO',
			activeSessionId:null,
			activeSessionUpdatedAt:null,
			securitySessionId:'security-session-1',
			securitySessionLastActivityAt:new Date(),
		}]);
		const token={id:'user-1',name:'User',email:'user@example.invalid',role:'USER',accountMode:'DEMO',sessionId:'opaque-token',authValidatedAt:Date.now()-1_000};

		await expect(jwtCallback()({token} as never)).resolves.toMatchObject({
			id:'user-1',role:'USER',accountMode:'DEMO',sessionId:'opaque-token',
		});
		expect(authMocks.queryRaw).toHaveBeenCalledOnce();
		expect(authMocks.securitySessionFindFirst).not.toHaveBeenCalled();
	});

	it('invalidates a JWT as soon as its server session is revoked',async()=>{
		authMocks.queryRaw.mockResolvedValue([{
			id:'user-1',
			name:'User',
			email:'user@example.invalid',
			role:'USER',
			status:'ACTIVE',
			accountMode:'DEMO',
			activeSessionId:null,
			activeSessionUpdatedAt:null,
			securitySessionId:null,
			securitySessionLastActivityAt:null,
		}]);
		const token={id:'user-1',name:'User',email:'user@example.invalid',role:'USER',accountMode:'DEMO',sessionId:'opaque-token',authValidatedAt:Date.now()};

		await expect(jwtCallback()({token} as never)).resolves.toMatchObject({id:'',role:undefined,sessionId:undefined});
		expect(authMocks.queryRaw).toHaveBeenCalledOnce();
	});

	it('revalidates session updates even when the previous database check was recent',async()=>{
		authMocks.queryRaw.mockResolvedValue([{
			id:'user-1',
			name:'User',
			email:'user@example.invalid',
			role:'USER',
			status:'ACTIVE',
			accountMode:'REAL',
			activeSessionId:null,
			activeSessionUpdatedAt:null,
			securitySessionId:'security-session-1',
			securitySessionLastActivityAt:new Date(),
		}]);
		const token={id:'user-1',name:'User',email:'user@example.invalid',role:'USER',accountMode:'DEMO',sessionId:'opaque-token',authValidatedAt:Date.now()-1_000};

		await expect(jwtCallback()({token,trigger:'update'} as never)).resolves.toMatchObject({
			id:'user-1',accountMode:'REAL',
		});
		expect(authMocks.queryRaw).toHaveBeenCalledOnce();
	});

	it('coalesces concurrent session validations for the same user and token',async()=>{
		let resolveQuery!:(rows:unknown[])=>void;
		authMocks.queryRaw.mockReturnValue(new Promise<unknown[]>(resolve=>{resolveQuery=resolve}));
		const lastActivityAt=new Date();
		const token={id:'user-1',name:'User',email:'user@example.invalid',role:'USER',accountMode:'DEMO',sessionId:'opaque-token',authValidatedAt:Date.now()-20_000};

		const first=jwtCallback()({token:{...token}} as never);
		const second=jwtCallback()({token:{...token}} as never);
		expect(authMocks.queryRaw).toHaveBeenCalledOnce();

		resolveQuery([{
			id:'user-1',
			name:'User',
			email:'user@example.invalid',
			role:'USER',
			status:'ACTIVE',
			accountMode:'DEMO',
			activeSessionId:null,
			activeSessionUpdatedAt:null,
			securitySessionId:'security-session-1',
			securitySessionLastActivityAt:lastActivityAt,
		}]);
		await expect(Promise.all([first,second])).resolves.toEqual([
			expect.objectContaining({id:'user-1',sessionId:'opaque-token'}),
			expect.objectContaining({id:'user-1',sessionId:'opaque-token'}),
		]);
	});

	it('slides the persistent database-session expiry during activity renewal',async()=>{
		const lastActivityAt=new Date(Date.now()-6*60_000);
		authMocks.queryRaw.mockResolvedValue([{
			id:'user-1',
			name:'User',
			email:'user@example.invalid',
			role:'USER',
			status:'ACTIVE',
			accountMode:'DEMO',
			activeSessionId:null,
			activeSessionUpdatedAt:null,
			securitySessionId:'security-session-1',
			securitySessionLastActivityAt:lastActivityAt,
		}]);
		authMocks.securitySessionUpdateMany.mockResolvedValue({count:1});
		const beforeRenewal=Date.now();

		await jwtCallback()({token:{
			id:'user-1',name:'User',email:'user@example.invalid',role:'USER',accountMode:'DEMO',
			sessionId:'opaque-token',authValidatedAt:beforeRenewal-6*60_000,
		}} as never);

		const renewal=authMocks.securitySessionUpdateMany.mock.calls[0][0];
		expect(renewal.where).toMatchObject({id:'security-session-1',revokedAt:null});
		expect(renewal.data.lastActivityAt).toBeInstanceOf(Date);
		expect(renewal.data.expiresAt.getTime()).toBeGreaterThanOrEqual(beforeRenewal+AUTH_SESSION_MAX_AGE_SECONDS*1000);
	});

	it('fails closed and identifies database timings when session queries fail',async()=>{
		const databaseError=Object.assign(new Error('sensitive database exception detail'),{code:'P1001'});
		authMocks.queryRaw.mockRejectedValue(databaseError);
		const warning=vi.spyOn(console,'warn').mockImplementation(()=>{});

		try{
			const token=await jwtCallback()({token:{id:'user-1',role:'USER',sessionId:'opaque-token'}} as never);

			expect(token).toMatchObject({id:'',name:null,email:null});
			expect(token.role).toBeUndefined();
			expect(token.sessionId).toBeUndefined();
			expect(warning).toHaveBeenCalledWith('[auth] Session validation failed closed.',expect.objectContaining({
				category:'DATABASE_UNAVAILABLE',
				databaseQueryCount:1,
				databaseQueries:[expect.objectContaining({operation:'session_state_and_security_validation',durationMs:expect.any(Number)})],
			}));
			expect(JSON.stringify(warning.mock.calls)).not.toContain('sensitive database exception detail');
		}finally{
			warning.mockRestore();
		}
	});

	it('preserves a recently validated session briefly during a database outage',async()=>{
		authMocks.queryRaw.mockRejectedValue(Object.assign(new Error('database unavailable'),{code:'P1001'}));
		const token={id:'user-1',name:'User',email:'user@example.invalid',role:'USER',accountMode:'DEMO',sessionId:'opaque-token',authValidatedAt:Date.now()-30_000};
		const warning=vi.spyOn(console,'warn').mockImplementation(()=>{});

		try{
			await expect(jwtCallback()({token} as never)).resolves.toMatchObject({
				id:'user-1',role:'USER',accountMode:'DEMO',sessionId:'opaque-token',
				authValidatedAt:token.authValidatedAt,
			});
			expect(warning).toHaveBeenCalledWith('[auth] Session validation temporarily using recent database validation.',expect.objectContaining({
				category:'DATABASE_UNAVAILABLE',
				gracePeriodMs:60_000,
			}));
		}finally{
			warning.mockRestore();
		}
	});

	it('does not extend the database-outage grace beyond one minute',async()=>{
		authMocks.queryRaw.mockRejectedValue(Object.assign(new Error('database unavailable'),{code:'P1001'}));
		const token={id:'user-1',name:'User',email:'user@example.invalid',role:'USER',accountMode:'DEMO',sessionId:'opaque-token',authValidatedAt:Date.now()-61_000};
		const result=await jwtCallback()({token} as never);

		expect(result.id).toBe('');
		expect(result.sessionId).toBeUndefined();
		expect(result.authValidatedAt).toBeUndefined();
	});

	it('starts a fresh short outage grace after credentials authenticate a different account',async()=>{
		authMocks.queryRaw.mockRejectedValue(Object.assign(new Error('database unavailable'),{code:'P1001'}));
		const previousValidation=Date.now()-1_000;
		const result=await jwtCallback()({token:{
			id:'previous-user',role:'USER',accountMode:'DEMO',sessionId:'previous-session',authValidatedAt:previousValidation,
		},user:{
			id:'new-user',name:'New User',email:'new@example.invalid',role:'USER',accountMode:'DEMO',sessionId:'new-session',
		}} as never);

		expect(result).toMatchObject({
			id:'new-user',name:'New User',email:'new@example.invalid',role:'USER',accountMode:'DEMO',sessionId:'new-session',
		});
		expect(result.authValidatedAt).toBeGreaterThan(previousValidation);
	});

	it('still rejects a session that the database confirms is missing',async()=>{
		authMocks.queryRaw.mockResolvedValue([{
			id:'user-1',
			name:'User',
			email:'user@example.invalid',
			role:'USER',
			status:'ACTIVE',
			accountMode:'DEMO',
			activeSessionId:null,
			activeSessionUpdatedAt:null,
			securitySessionId:null,
			securitySessionLastActivityAt:null,
		}]);
		const result=await jwtCallback()({token:{
			id:'user-1',role:'USER',accountMode:'DEMO',sessionId:'opaque-token',authValidatedAt:Date.now()-20_000,
		}} as never);

		expect(result.id).toBe('');
		expect(result.sessionId).toBeUndefined();
		expect(result.authValidatedAt).toBeUndefined();
	});

	it('bounds session validation when database queries never resolve',async()=>{
		vi.useFakeTimers();
		const neverResolves=new Promise<never>(()=>{});
		authMocks.queryRaw.mockReturnValue(neverResolves);
		const warning=vi.spyOn(console,'warn').mockImplementation(()=>{});

		try{
			const validation=jwtCallback()({token:{id:'never-user',role:'USER',sessionId:'never-session'}} as never);
			await vi.advanceTimersByTimeAsync(5_100);
			const token=await validation;

			expect(token.id).toBe('');
			expect(warning).toHaveBeenCalledWith('[auth] Session validation failed closed.',expect.objectContaining({
				category:'DATABASE_TIMEOUT',
				databaseQueryCount:1,
			}));
		}finally{
			warning.mockRestore();
			vi.useRealTimers();
		}
	});

	it('does not duplicate a database query after concurrent callers time out',async()=>{
		vi.useFakeTimers();
		let resolveQuery!:(rows:unknown[])=>void;
		authMocks.queryRaw.mockReturnValue(new Promise<unknown[]>(resolve=>{resolveQuery=resolve}));

		try{
			const first=jwtCallback()({token:{id:'slow-user',role:'USER',sessionId:'slow-session'}} as never);
			const second=jwtCallback()({token:{id:'slow-user',role:'USER',sessionId:'slow-session'}} as never);
			await vi.advanceTimersByTimeAsync(5_100);

			await expect(Promise.all([first,second])).resolves.toEqual([
				expect.objectContaining({id:''}),
				expect.objectContaining({id:''}),
			]);
			expect(authMocks.queryRaw).toHaveBeenCalledOnce();

			resolveQuery([]);
			await Promise.resolve();
			authMocks.queryRaw.mockResolvedValue([]);
			await jwtCallback()({token:{id:'slow-user',role:'USER',sessionId:'slow-session'}} as never);
			expect(authMocks.queryRaw).toHaveBeenCalledTimes(2);
		}finally{
			resolveQuery?.([]);
			vi.useRealTimers();
		}
	});

	it('allows a slow database validation to complete within its bounded deadline',async()=>{
		vi.useFakeTimers();
		const lastActivityAt=new Date();
		authMocks.queryRaw.mockImplementation(()=>new Promise(resolve=>setTimeout(()=>resolve([{
			id:'user-1',
			name:'User',
			email:'user@example.invalid',
			role:'USER',
			status:'ACTIVE',
			accountMode:'DEMO',
			activeSessionId:null,
			activeSessionUpdatedAt:null,
			securitySessionId:'security-session-1',
			securitySessionLastActivityAt:lastActivityAt,
		}]),3_000)));
		const warning=vi.spyOn(console,'warn').mockImplementation(()=>{});

		try{
			const validation=jwtCallback()({token:{id:'user-1',role:'USER',sessionId:'opaque-token'}} as never);
			await vi.advanceTimersByTimeAsync(3_000);

			await expect(validation).resolves.toMatchObject({id:'user-1',sessionId:'opaque-token'});
			expect(warning).not.toHaveBeenCalled();
		}finally{
			warning.mockRestore();
			vi.useRealTimers();
		}
	});

	it('validates account and security-session state in one database query',async()=>{
		const lastActivityAt=new Date();
		authMocks.queryRaw.mockResolvedValue([{
			id:'user-1',
			name:'User',
			email:'user@example.invalid',
			role:'USER',
			status:'ACTIVE',
			accountMode:'DEMO',
			activeSessionId:null,
			activeSessionUpdatedAt:null,
			securitySessionId:'security-session-1',
			securitySessionLastActivityAt:lastActivityAt,
		}]);
		const info=vi.spyOn(console,'info').mockImplementation(()=>{});

		try{
			const token=await jwtCallback()({token:{id:'user-1',role:'USER',sessionId:'opaque-token'}} as never);

			expect(token).toMatchObject({id:'user-1',name:'User',email:'user@example.invalid',role:'USER',accountMode:'DEMO'});
			expect(authMocks.queryRaw).toHaveBeenCalledOnce();
			expect(authMocks.userFindUnique).not.toHaveBeenCalled();
			expect(authMocks.securitySessionFindFirst).not.toHaveBeenCalled();
			expect(info).toHaveBeenCalledWith('[auth] Session validation timing.',expect.objectContaining({
				databaseQueryCount:1,
				databaseQueries:[expect.objectContaining({operation:'session_state_and_security_validation',durationMs:expect.any(Number)})],
				authenticated:true,
			}));
		}finally{
			info.mockRestore();
		}
	});

	it('uses legacy active-session state when the security-session table is unavailable',async()=>{
		authMocks.queryRaw.mockRejectedValue(Object.assign(new Error('schema mismatch'),{code:'P2021'}));
		authMocks.userFindUnique.mockResolvedValue({
			id:'user-1',
			name:'User',
			email:'user@example.invalid',
			role:'USER',
			status:'ACTIVE',
			accountMode:'DEMO',
			activeSessionId:'opaque-token',
			activeSessionUpdatedAt:new Date(),
		});

		const token=await jwtCallback()({token:{id:'user-1',role:'USER',sessionId:'opaque-token'}} as never);

		expect(token).toMatchObject({id:'user-1',name:'User',email:'user@example.invalid',role:'USER',accountMode:'DEMO'});
		expect(authMocks.userFindUnique).toHaveBeenCalledOnce();
	});

	it('falls back when PostgreSQL reports a missing security-session table from raw SQL',async()=>{
		authMocks.queryRaw.mockRejectedValue(Object.assign(new Error('raw query failed'),{
			code:'P2010',
			meta:{code:'42P01'},
		}));
		authMocks.userFindUnique.mockResolvedValue({
			id:'user-1',
			name:'User',
			email:'user@example.invalid',
			role:'USER',
			status:'ACTIVE',
			accountMode:'DEMO',
			activeSessionId:'opaque-token',
			activeSessionUpdatedAt:new Date(),
		});

		const token=await jwtCallback()({token:{id:'user-1',role:'USER',sessionId:'opaque-token'}} as never);

		expect(token).toMatchObject({id:'user-1',name:'User',email:'user@example.invalid',role:'USER',accountMode:'DEMO'});
		expect(authMocks.userFindUnique).toHaveBeenCalledOnce();
	});
});

describe('session callback exposure',()=>{
	it('exposes only the session hash and a short identifier, never the raw session token',async()=>{
		const rawSessionToken='sensitive-session-token';
		const session={user:{}} as never;
		const callback=authOptions.callbacks?.session;
		if(!callback)throw new Error('Session callback is unavailable.');
		const result=await callback({session,token:{id:'user-1',sessionId:rawSessionToken},} as never);
		if(!result.user||!('sessionHash' in result.user))throw new Error('Session callback did not return the authenticated session.');
		expect(result.user.sessionId).not.toBe(rawSessionToken);
		expect(result.user.sessionId).toHaveLength(12);
		expect(result.user.sessionHash).toBe(createHash('sha256').update(rawSessionToken).digest('hex'));
	});
});

describe('resolveCredentialLookup',()=>{
  it('uses the configured admin email when the configured admin username is supplied',()=>{
    expect(resolveCredentialLookup('admin','admin@example.invalid','admin','admin-configured@example.invalid')).toEqual({
      isAdminUsername:true,
      lookupEmail:'admin-configured@example.invalid',
    });
  });

  it('falls back to the configured admin account when an admin username differs from Render config',()=>{
    expect(resolveCredentialLookup('administrator','administrator','configured-admin','admin-configured@example.invalid',true)).toEqual({
      isAdminUsername:true,
      lookupEmail:'admin-configured@example.invalid',
    });
  });

  it('uses the supplied email for administrator sign-in when an email is entered',()=>{
    expect(resolveCredentialLookup('other-admin@example.invalid','other-admin@example.invalid','admin','admin-configured@example.invalid',true)).toEqual({
      isAdminUsername:true,
      lookupEmail:'other-admin@example.invalid',
    });
  });

  it('normalizes the configured admin email before database lookup',()=>{
    expect(resolveCredentialLookup('admin','admin@example.invalid','admin',' ADMIN-CONFIGURED@EXAMPLE.INVALID ')).toEqual({
      isAdminUsername:true,
      lookupEmail:'admin-configured@example.invalid',
    });
  });

  describe('matchesConfiguredAdminPassword',()=>{
    it('accepts only the currently configured admin password',()=>{
      expect(matchesConfiguredAdminPassword('current-admin-password','current-admin-password')).toBe(true);
      expect(matchesConfiguredAdminPassword('previous-admin-password','current-admin-password')).toBe(false);
    });

    it('rejects sign-in when no admin password is configured',()=>{
      expect(matchesConfiguredAdminPassword('any-password','')).toBe(false);
    });
  });

  it('uses the configured admin email for the dedicated admin login form',()=>{
    expect(resolveCredentialLookup('admin-configured@example.invalid','admin-configured@example.invalid','admin','admin-configured@example.invalid',true)).toEqual({
      isAdminUsername:true,
      lookupEmail:'admin-configured@example.invalid',
    });
  });

  it('looks up the supplied email and requires an admin role on the dedicated admin login form',()=>{
    expect(resolveCredentialLookup('other-admin@example.invalid','other-admin@example.invalid','admin','admin-configured@example.invalid',true)).toEqual({
      isAdminUsername:true,
      lookupEmail:'other-admin@example.invalid',
    });
  });

  it('keeps normal users on their supplied email',()=>{
    expect(resolveCredentialLookup('customer@example.invalid','customer@example.invalid','admin','admin@example.invalid')).toEqual({
      isAdminUsername:false,
      lookupEmail:'customer@example.invalid',
    });
  });

  it('does not treat an unrelated username as the configured admin',()=>{
    expect(resolveCredentialLookup('other','other@example.invalid','admin','admin@example.invalid')).toEqual({
      isAdminUsername:false,
      lookupEmail:'other@example.invalid',
    });
  });
});

describe('matchesConfiguredAdminIdentity',()=>{
  it('accepts only the configured admin username or email',()=>{
    expect(matchesConfiguredAdminIdentity(' Admin ','other@example.invalid','admin','admin@example.invalid')).toBe(true);
    expect(matchesConfiguredAdminIdentity('other','ADMIN@example.invalid','admin','admin@example.invalid')).toBe(true);
    expect(matchesConfiguredAdminIdentity('other','other@example.invalid','admin','admin@example.invalid')).toBe(false);
    expect(matchesConfiguredAdminIdentity('admin','admin@example.invalid','admin',undefined)).toBe(false);
  });
});
