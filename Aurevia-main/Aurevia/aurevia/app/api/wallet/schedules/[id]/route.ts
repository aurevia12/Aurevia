import {NextResponse} from 'next/server';
import {z,ZodError} from 'zod';
import {authFailureStatus,requireUser} from '@/lib/auth';
import {db} from '@/lib/db';
import {isAllowedMutationOrigin} from '@/lib/request-security';
import {UserStatus} from '@prisma/client';

const paramsSchema=z.object({id:z.string().min(1).max(64)});

export async function DELETE(request:Request,{params}:{params:Promise<{id:string}>}){
	try{
		if(!isAllowedMutationOrigin(request))return NextResponse.json({error:'Cross-origin request rejected.'},{status:403});
		const user=await requireUser();
		const {id}=paramsSchema.parse(await params);
		const profile=await db.user.findUnique({where:{id:user.id},select:{accountMode:true,status:true,role:true}});
		if(!profile||profile.status!==UserStatus.ACTIVE||profile.role!=='USER'||profile.accountMode!==user.accountMode){
			return NextResponse.json({error:'Wallet account is unavailable.'},{status:403});
		}
		const result=await db.$transaction(async tx=>{
			await tx.$queryRaw`SELECT "id" FROM "WalletSchedule" WHERE "id" = ${id} FOR UPDATE`;
			const schedule=await tx.walletSchedule.findFirst({where:{id,userId:user.id,accountMode:profile.accountMode}});
			if(!schedule)throw new Error('WALLET_SCHEDULE_NOT_FOUND');
			if(!schedule.active)return {schedule,replayed:true};
			const updated=await tx.walletSchedule.update({where:{id},data:{active:false}});
			await tx.auditLog.create({data:{actorId:user.id,action:'WALLET_SCHEDULE_CANCELLED',entity:'WALLET_SCHEDULE',entityId:id,metadata:{
				accountMode:schedule.accountMode,type:schedule.type,nextRunAt:schedule.nextRunAt.toISOString(),runCount:schedule.runCount,
			}}});
			return {schedule:updated,replayed:false};
		});
		return NextResponse.json({ok:true,schedule:result.schedule,replayed:result.replayed},{headers:{'Cache-Control':'private, no-store'}});
	}catch(error){
		const status=authFailureStatus(error);
		if(status)return NextResponse.json({error:status===401?'Unauthorized':'Forbidden'},{status});
		if(error instanceof ZodError)return NextResponse.json({error:'Invalid wallet schedule.'},{status:400});
		if(error instanceof Error&&error.message==='WALLET_SCHEDULE_NOT_FOUND')return NextResponse.json({error:'Wallet schedule not found.'},{status:404});
		console.error('Wallet schedule cancellation failed.',error instanceof Error?error.name:'UnknownError');
		return NextResponse.json({error:'Unable to cancel the wallet schedule.'},{status:503});
	}
}
