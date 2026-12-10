import {NextResponse} from 'next/server';
import {getServerSession} from 'next-auth';
import {Role,UserStatus} from '@prisma/client';
import {authOptions} from '@/lib/auth-options';
import {assertCurrentTermsAccepted,authFailureStatus} from '@/lib/auth';
import {db} from '@/lib/db';
import {fileEncryptionAlgorithm,fileEncryptionVersion} from '@/lib/file-encryption';

export async function GET(){
	const headers={'Cache-Control':'private, no-store'};
	try{
		const session=await getServerSession(authOptions);
		if(!session?.user?.id)throw new Error('UNAUTHORIZED');
		if(session.user.role!=='USER'&&session.user.role!=='ADMIN')throw new Error('FORBIDDEN');
		await assertCurrentTermsAccepted(session.user.id);
		const current=await db.user.findUnique({where:{id:session.user.id},select:{status:true}});
		if(!current||current.status!==UserStatus.ACTIVE)throw new Error('FORBIDDEN');
		const recipients=await db.userEncryptionIdentity.findMany({
			where:{
				revokedAt:null,version:fileEncryptionVersion,algorithm:fileEncryptionAlgorithm,
				userId:{not:session.user.id},
				user:{role:Role.ADMIN,status:UserStatus.ACTIVE},
			},
			select:{id:true,userId:true,version:true,publicKey:true},
			orderBy:{createdAt:'asc'},
		});
		return NextResponse.json({
			recipients:recipients.map(({id,...recipient})=>({identityId:id,...recipient})),
		},{headers});
	}catch(error){
		const status=authFailureStatus(error);
		if(status)return NextResponse.json({error:status===401?'Unauthorized':'Forbidden'},{status,headers});
		console.error('[file-encryption] Admin-recipient lookup failed.',{errorName:error instanceof Error?error.name:'UnknownError'});
		return NextResponse.json({error:'Authorized encryption recipients are temporarily unavailable.'},{status:503,headers});
	}
}
