import {AccountMode,Prisma,WalletOperationType,WalletScheduleFrequency,WalletPayeeType,UserStatus} from '@prisma/client';
import {NextResponse} from 'next/server';
import {z,ZodError} from 'zod';
import {authFailureStatus,requireUser} from '@/lib/auth';
import {db} from '@/lib/db';
import {distributedRateLimit} from '@/lib/distributed-rate-limit';
import {isAllowedMutationOrigin} from '@/lib/request-security';
import {getWalletOperationQuote,WalletOperationError,advanceWalletSchedule} from '@/lib/wallet-operations';

const schema=z.object({
	type:z.enum([WalletOperationType.SUBSCRIPTION_PAYMENT,WalletOperationType.SCHEDULED_PAYMENT]),
	amount:z.union([z.number(),z.string().trim().min(1)]),
	currency:z.string().trim().length(3),
	frequency:z.nativeEnum(WalletScheduleFrequency),
	payeeId:z.string().min(1).max(64).optional(),
	recipientExchangeId:z.string().trim().min(4).max(40).optional(),
	firstRunAt:z.string().datetime({offset:true}).optional(),
	endsAt:z.string().datetime({offset:true}).optional(),
	maximumRuns:z.number().int().min(1).max(1000).optional(),
	expectedFeeAmount:z.union([z.number(),z.string().trim().min(1)]),
}).strict().superRefine((value,context)=>{
	if(value.type===WalletOperationType.SUBSCRIPTION_PAYMENT&&(!value.payeeId||value.recipientExchangeId)){
		context.addIssue({code:'custom',path:['payeeId'],message:'Choose one internal merchant for the subscription.'});
	}
	if(value.type===WalletOperationType.SCHEDULED_PAYMENT&&Boolean(value.payeeId)===Boolean(value.recipientExchangeId)){
		context.addIssue({code:'custom',path:['payeeId'],message:'Choose exactly one internal payee or Aurevia wallet recipient.'});
	}
});

export async function GET(){
	try{
		const user=await requireUser();
		const profile=await db.user.findUnique({where:{id:user.id},select:{accountMode:true,status:true,role:true}});
		if(!profile||profile.status!==UserStatus.ACTIVE||profile.role!=='USER'||profile.accountMode!==user.accountMode){
			return NextResponse.json({error:'Wallet account is unavailable.'},{status:403});
		}
		const schedules=await db.walletSchedule.findMany({
			where:{userId:user.id,accountMode:profile.accountMode},
			include:{payee:{select:{name:true,code:true}},counterpartyUser:{select:{aureviaExchangeId:true}}},
			orderBy:{createdAt:'desc'},
			take:100,
		});
		return NextResponse.json({accountMode:profile.accountMode,schedules:schedules.map(schedule=>({
			id:schedule.id,type:schedule.type,frequency:schedule.frequency,amount:schedule.amount,currency:schedule.currency,
			fixedFee:schedule.fixedFee,feePercent:schedule.feePercent,description:schedule.description,nextRunAt:schedule.nextRunAt,
			endsAt:schedule.endsAt,maximumRuns:schedule.maximumRuns,runCount:schedule.runCount,active:schedule.active,
			lastExecutedAt:schedule.lastExecutedAt,payee:schedule.payee,counterpartyExchangeId:schedule.counterpartyUser?.aureviaExchangeId,
		}))},{headers:{'Cache-Control':'private, no-store'}});
	}catch(error){
		const status=authFailureStatus(error);
		if(status)return NextResponse.json({error:status===401?'Unauthorized':'Forbidden'},{status});
		console.error('Wallet schedules unavailable.',error instanceof Error?error.name:'UnknownError');
		return NextResponse.json({error:'Wallet schedules are temporarily unavailable.'},{status:503});
	}
}

export async function POST(request:Request){
	try{
		if(!isAllowedMutationOrigin(request))return NextResponse.json({error:'Cross-origin request rejected.'},{status:403});
		const user=await requireUser();
		const profile=await db.user.findUnique({where:{id:user.id},select:{accountMode:true,status:true,role:true,accountRestricted:true}});
		if(!profile||profile.status!==UserStatus.ACTIVE||profile.role!=='USER'||profile.accountRestricted){
			return NextResponse.json({error:'Wallet account is unavailable.'},{status:403});
		}
		if(profile.accountMode!==user.accountMode||![AccountMode.DEMO,AccountMode.REAL].includes(profile.accountMode)){
			return NextResponse.json({error:'Your wallet mode changed. Refresh and try again.'},{status:409});
		}
		const input=schema.parse(await request.json());
		const idempotencyKey=request.headers.get('Idempotency-Key')||'';
		if(!/^[A-Za-z0-9_-]{12,128}$/.test(idempotencyKey))return NextResponse.json({error:'A valid idempotency key is required.'},{status:400});
		await distributedRateLimit(`wallet-schedule:${user.id}`,10,60_000);
		const now=new Date();
		const requestedStart=input.firstRunAt?new Date(input.firstRunAt):advanceWalletSchedule(now,input.frequency);
		if(requestedStart.getTime()<now.getTime()+5*60_000)return NextResponse.json({error:'The first scheduled payment must be at least five minutes in the future.'},{status:400});
		const endsAt=input.endsAt?new Date(input.endsAt):null;
		if(endsAt&&endsAt<=requestedStart)return NextResponse.json({error:'The schedule end must be after its first payment.'},{status:400});
		const result=await db.$transaction(async tx=>{
			let counterpartyUserId:string|undefined;
			if(input.recipientExchangeId){
				const recipient=await tx.user.findUnique({where:{aureviaExchangeId:input.recipientExchangeId},select:{id:true,accountMode:true,status:true,accountRestricted:true}});
				if(!recipient||recipient.status!==UserStatus.ACTIVE||recipient.accountRestricted||recipient.accountMode!==profile.accountMode||recipient.id===user.id){
					throw new WalletOperationError('RECIPIENT_UNAVAILABLE');
				}
				counterpartyUserId=recipient.id;
			}
			let payee:null|{id:string;type:WalletPayeeType;name:string;active:boolean;currencies:string[]}=null;
			if(input.payeeId){
				payee=await tx.walletPayee.findUnique({where:{id:input.payeeId},select:{id:true,type:true,name:true,active:true,currencies:true}});
				if(!payee?.active||!payee.currencies.includes(input.currency.toUpperCase()))throw new WalletOperationError('PAYEE_UNAVAILABLE');
				if(input.type===WalletOperationType.SUBSCRIPTION_PAYMENT&&payee.type!==WalletPayeeType.MERCHANT)throw new WalletOperationError('MERCHANT_NOT_AVAILABLE');
			}
			const scopedKey=`${user.id}:${idempotencyKey}`;
			const existing=await tx.walletSchedule.findUnique({where:{idempotencyKey:scopedKey}});
			if(existing){
				if(existing.userId!==user.id||existing.accountMode!==profile.accountMode||existing.type!==input.type||
					existing.frequency!==input.frequency||existing.currency!==input.currency.toUpperCase()||
					!existing.amount.equals(input.amount)||existing.counterpartyUserId!==(counterpartyUserId??null)||
					existing.payeeId!==(payee?.id??null)||existing.nextRunAt.getTime()!==requestedStart.getTime()){
					throw new WalletOperationError('IDEMPOTENCY_KEY_REUSED');
				}
				return {schedule:existing,replayed:true};
			}
			const quote=await getWalletOperationQuote(tx,{
				accountMode:profile.accountMode,type:input.type,amount:input.amount,currency:input.currency,
			});
			if(!quote.feeAmount.equals(new Prisma.Decimal(input.expectedFeeAmount)))throw new WalletOperationError('FEE_POLICY_CHANGED');
			const description=input.type===WalletOperationType.SUBSCRIPTION_PAYMENT
				?`Internal subscription · ${payee!.name}`
				:`Internal recurring payment · ${payee?.name??'Aurevia wallet recipient'}`;
			const schedule=await tx.walletSchedule.create({data:{
				userId:user.id,counterpartyUserId,payeeId:payee?.id,accountMode:profile.accountMode,type:input.type,
				frequency:input.frequency,amount:quote.amount,currency:quote.currency,fixedFee:quote.fixedFee,feePercent:quote.feePercent,
				idempotencyKey:scopedKey,description,nextRunAt:requestedStart,endsAt,maximumRuns:input.maximumRuns,
			}});
			await tx.auditLog.create({data:{actorId:user.id,action:'WALLET_SCHEDULE_CREATED',entity:'WALLET_SCHEDULE',entityId:schedule.id,metadata:{
				accountMode:schedule.accountMode,type:schedule.type,frequency:schedule.frequency,amount:schedule.amount.toString(),
				currency:schedule.currency,fixedFee:schedule.fixedFee.toString(),feePercent:schedule.feePercent.toString(),
				payeeId:schedule.payeeId,counterpartyUserId:schedule.counterpartyUserId,nextRunAt:schedule.nextRunAt.toISOString(),
				endsAt:schedule.endsAt?.toISOString()??null,maximumRuns:schedule.maximumRuns,internalOnly:true,
			}}});
			return {schedule,replayed:false};
		},{isolationLevel:Prisma.TransactionIsolationLevel.Serializable,maxWait:5_000,timeout:15_000});
		return NextResponse.json({schedule:result.schedule,replayed:result.replayed},{status:result.replayed?200:201,headers:{'Cache-Control':'private, no-store'}});
	}catch(error){
		const status=authFailureStatus(error);
		if(status)return NextResponse.json({error:status===401?'Unauthorized':'Forbidden'},{status});
		if(error instanceof ZodError)return NextResponse.json({error:'Check the recipient, payee, amount, fee quote, and schedule.'},{status:400});
		if(error instanceof WalletOperationError){
			const code=error.code;
			const httpStatus=['RECIPIENT_UNAVAILABLE','PAYEE_UNAVAILABLE','WALLET_ACCOUNT_UNAVAILABLE'].includes(code)?403:
				['IDEMPOTENCY_KEY_REUSED','FEE_POLICY_CHANGED','WALLET_OPERATION_DISABLED'].includes(code)?409:
				code==='DAILY_LIMIT_EXCEEDED'?429:400;
			return NextResponse.json({error:code.replaceAll('_',' ').toLowerCase()},{status:httpStatus});
		}
		if(error instanceof Error&&error.message==='RATE_LIMITED')return NextResponse.json({error:'Too many schedule changes. Try again later.'},{status:429});
		if(error&&typeof error==='object'&&'code'in error&&String(error.code)==='P2002')return NextResponse.json({error:'This wallet schedule was already received.'},{status:409});
		console.error('Wallet schedule creation failed.',error instanceof Error?error.name:'UnknownError');
		return NextResponse.json({error:'Unable to create the wallet schedule.'},{status:503});
	}
}
