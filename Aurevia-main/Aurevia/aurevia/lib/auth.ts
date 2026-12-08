import {getServerSession} from 'next-auth';
import {authOptions} from '@/lib/auth-options';
import {getLegalAcceptanceStatus} from '@/lib/legal-acceptance';
import {assertPrimaryAdminAccount} from '@/lib/single-admin';
import {db} from '@/lib/db';
import {Role,UserStatus} from '@prisma/client';

export function authFailureStatus(error:unknown):401|403|null{
	if(!(error instanceof Error))return null;
	if(error.message==='UNAUTHORIZED')return 401;
	if(error.message==='FORBIDDEN')return 403;
	return null;
}

export async function assertCurrentTermsAccepted(userId:string){
	const outstanding=await getLegalAcceptanceStatus(userId);
	if(outstanding.some(document=>!document.accepted))throw new Error('FORBIDDEN');
}

export async function requireUser(options:{skipTermsAcceptance?:boolean}={}){
	const session=await getServerSession(authOptions);
	if(!session?.user?.id)throw new Error('UNAUTHORIZED');
	if(!/^[a-f0-9]{64}$/.test(session.user.sessionHash))throw new Error('UNAUTHORIZED');
	if(session.user.role!=='USER')throw new Error('FORBIDDEN');
	if(!options.skipTermsAcceptance)await assertCurrentTermsAccepted(session.user.id);
	return session.user;
}

export async function requireAdmin(options:{skipTermsAcceptance?:boolean}={}){
	const session=await getServerSession(authOptions);
	if(!session?.user?.id)throw new Error('UNAUTHORIZED');
	if(session.user.role!=='ADMIN')throw new Error('FORBIDDEN');
	if(!options.skipTermsAcceptance)await assertCurrentTermsAccepted(session.user.id);
	await assertPrimaryAdminAccount(db,session.user.id);
	return session.user;
}

export async function requireFinancialReviewer(options:{skipTermsAcceptance?:boolean}={}){
	const session=await getServerSession(authOptions);
	if(!session?.user?.id)throw new Error('UNAUTHORIZED');
	if(session.user.role!=='ADMIN'&&session.user.role!=='REVIEWER')throw new Error('FORBIDDEN');
	if(!/^[a-f0-9]{64}$/.test(session.user.sessionHash))throw new Error('UNAUTHORIZED');
	if(!options.skipTermsAcceptance)await assertCurrentTermsAccepted(session.user.id);
	if(session.user.role==='ADMIN'){
		await assertPrimaryAdminAccount(db,session.user.id);
	}else{
		const reviewer=await db.user.findUnique({where:{id:session.user.id},select:{role:true,status:true}});
		if(reviewer?.role!==Role.REVIEWER||reviewer.status!==UserStatus.ACTIVE)throw new Error('FORBIDDEN');
	}
	return session.user;
}
