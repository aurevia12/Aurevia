import {Prisma,Role,UserStatus} from '@prisma/client';
import {getServerConfiguration} from '@/lib/config/env';

type AdminIdentityTx=Prisma.TransactionClient|{user:{findUnique:(args:unknown)=>Promise<unknown>;count:(args:unknown)=>Promise<number>}};

export function configuredPrimaryAdminEmail():string{
	return getServerConfiguration().auth.adminEmail.trim().toLowerCase();
}

export function isConfiguredPrimaryAdmin(user:{email?:string|null;role?:unknown}):boolean{
	const configuredEmail=configuredPrimaryAdminEmail();
	if(configuredEmail)return user.role===Role.ADMIN&&typeof user.email==='string'&&user.email.toLowerCase()===configuredEmail;
	return user.role===Role.ADMIN;
}

export async function assertPrimaryAdminAccount(tx:AdminIdentityTx,userId:string):Promise<{id:string;email:string;role:Role;status:UserStatus}>{
	const findUnique=(tx.user.findUnique as (args:unknown)=>Promise<{id:string;email:string;role:Role;status:UserStatus}|null>);
	const administrator=await findUnique({where:{id:userId},select:{id:true,email:true,role:true,status:true}});
	if(!administrator||administrator.status!==UserStatus.ACTIVE||administrator.role!==Role.ADMIN)throw new Error('ADMIN_ACCOUNT_REQUIRED');
	if(!isConfiguredPrimaryAdmin(administrator)){
		throw new Error('PRIMARY_ADMIN_REQUIRED');
	}
	const count=await tx.user.count({where:{role:Role.ADMIN}});
	if(count!==1)throw new Error('SINGLE_ADMIN_INVARIANT');
	return administrator;
}
