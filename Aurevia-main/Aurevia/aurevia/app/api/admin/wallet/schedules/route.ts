import {NextResponse} from 'next/server';
import {Prisma} from '@prisma/client';
import {z,ZodError} from 'zod';
import {requireAdmin} from '@/lib/auth';
import {db} from '@/lib/db';
import {assertActiveBankAdmin} from '@/lib/platform-bank';

const cancelSchema=z.object({
	id:z.string().min(1).max(64),
	note:z.string().trim().min(3).max(300),
}).strict();

export async function GET(){
	try{
		await requireAdmin();
		const schedules=await db.walletSchedule.findMany({
			include:{
				user:{select:{id:true,name:true,email:true}},
				payee:{select:{name:true,code:true,type:true}},
				counterpartyUser:{select:{aureviaExchangeId:true}},
			},
			orderBy:{createdAt:'desc'},
			take:200,
		});
		return NextResponse.json({schedules},{headers:{'Cache-Control':'private, no-store'}});
	}catch(error){
		if(error instanceof Error&&error.message==='UNAUTHORIZED')return NextResponse.json({error:'Unauthorized'},{status:401});
		return NextResponse.json({error:'Forbidden'},{status:403});
	}
}

export async function PATCH(request:Request){
	try{
		const admin=await requireAdmin();
		const input=cancelSchema.parse(await request.json());
		const idempotencyKey=request.headers.get('Idempotency-Key')||'';
		if(!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(idempotencyKey)){
			return NextResponse.json({error:'A valid idempotency key is required.'},{status:400});
		}
		const result=await db.$transaction(async tx=>{
			await assertActiveBankAdmin(tx,admin.id);
			const replay=await tx.auditLog.findFirst({
				where:{entity:'WALLET_SCHEDULE',entityId:input.id,action:'WALLET_SCHEDULE_CANCELLED',metadata:{path:['idempotencyKey'],equals:idempotencyKey}},
				select:{id:true},
			});
			const schedule=await tx.walletSchedule.findUnique({
				where:{id:input.id},
				include:{user:{select:{id:true,name:true,email:true}},payee:{select:{name:true,code:true,type:true}},counterpartyUser:{select:{aureviaExchangeId:true}}},
			});
			if(!schedule)throw new Error('SCHEDULE_NOT_FOUND');
			if(replay)return {schedule,replayed:true};
			if(!schedule.active)throw new Error('SCHEDULE_NOT_ACTIVE');
			const changed=await tx.walletSchedule.updateMany({where:{id:schedule.id,active:true},data:{active:false}});
			if(changed.count!==1)throw new Error('SCHEDULE_NOT_ACTIVE');
			await tx.auditLog.create({data:{
				actorId:admin.id,action:'WALLET_SCHEDULE_CANCELLED',entity:'WALLET_SCHEDULE',entityId:schedule.id,
				metadata:{idempotencyKey,note:input.note,accountMode:schedule.accountMode,type:schedule.type,userId:schedule.userId,payeeId:schedule.payeeId,internalOnly:true},
			}});
			return {schedule:{...schedule,active:false},replayed:false};
		},{isolationLevel:Prisma.TransactionIsolationLevel.Serializable,maxWait:5_000,timeout:15_000});
		return NextResponse.json(result,{headers:{'Cache-Control':'private, no-store'}});
	}catch(error){
		if(error instanceof Error&&error.message==='UNAUTHORIZED')return NextResponse.json({error:'Unauthorized'},{status:401});
		if(error instanceof Error&&error.message==='FORBIDDEN')return NextResponse.json({error:'Forbidden'},{status:403});
		if(error instanceof ZodError)return NextResponse.json({error:'Provide a schedule and an audit note.'},{status:400});
		if(error instanceof Error&&error.message==='ADMIN_ACCOUNT_REQUIRED')return NextResponse.json({error:'An active administrator account is required.'},{status:403});
		if(error instanceof Error&&error.message==='SCHEDULE_NOT_FOUND')return NextResponse.json({error:'Wallet schedule not found.'},{status:404});
		if(error instanceof Error&&error.message==='SCHEDULE_NOT_ACTIVE')return NextResponse.json({error:'This wallet schedule is already inactive.'},{status:409});
		if(error&&typeof error==='object'&&'code'in error&&String(error.code)==='P2034')return NextResponse.json({error:'The schedule changed while this action was recorded. Refresh and retry.'},{status:409});
		console.error('Admin wallet schedule update failed.',error instanceof Error?error.name:'UnknownError');
		return NextResponse.json({error:'Unable to cancel the internal wallet schedule.'},{status:503});
	}
}
