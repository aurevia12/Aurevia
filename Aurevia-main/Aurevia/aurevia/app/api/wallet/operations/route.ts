import {AccountMode,Prisma,WalletOperationType} from '@prisma/client';
import {NextResponse} from 'next/server';
import {z,ZodError} from 'zod';
import {authFailureStatus,requireUser} from '@/lib/auth';
import {db} from '@/lib/db';
import {jsonSafe} from '@/lib/serializers';
import {distributedRateLimit} from '@/lib/distributed-rate-limit';
import {isAllowedMutationOrigin} from '@/lib/request-security';
import {createWalletOperation,isUserWalletOperationType,WalletOperationError} from '@/lib/wallet-operations';

const schema=z.object({
	type:z.nativeEnum(WalletOperationType),
	amount:z.union([z.number(),z.string().trim().min(1)]),
	currency:z.string().trim().length(3),
	payeeId:z.string().min(1).max(64).optional(),
	recipientExchangeId:z.string().trim().min(4).max(40).optional(),
	expectedFeeAmount:z.union([z.number(),z.string().trim().min(1)]),
}).strict().superRefine((value,context)=>{
	if(value.type===WalletOperationType.TRANSFER&&!value.recipientExchangeId){
		context.addIssue({code:'custom',path:['recipientExchangeId'],message:'Choose an Aurevia wallet recipient.'});
	}
	if(value.type!==WalletOperationType.TRANSFER&&!value.payeeId){
		context.addIssue({code:'custom',path:['payeeId'],message:'Choose an internal Aurevia payee.'});
	}
});

function safeOperation(operation:Awaited<ReturnType<typeof createWalletOperation>>['operation']){
	return {
		id:operation.id,
		type:operation.type,
		status:operation.status,
		amount:operation.amount,
		feeAmount:operation.feeAmount,
		currency:operation.currency,
		reference:operation.reference,
		description:operation.description,
		createdAt:operation.createdAt,
		ledgerTransactionId:operation.ledgerTransactionId,
	};
}

export async function GET(){
	try{
		const user=await requireUser();
		const profile=await db.user.findUnique({where:{id:user.id},select:{accountMode:true,status:true,role:true}});
		if(!profile||profile.status!=='ACTIVE'||profile.role!=='USER')return NextResponse.json({error:'Wallet account is unavailable.'},{status:403});
		if(profile.accountMode!==user.accountMode)return NextResponse.json({error:'Your wallet mode changed. Refresh and try again.'},{status:409});
		const [operations,schedules]=await Promise.all([
			db.walletOperation.findMany({
				where:{accountMode:profile.accountMode,OR:[{userId:user.id},{counterpartyUserId:user.id}]},
				include:{payee:{select:{name:true,code:true,type:true}},user:{select:{aureviaExchangeId:true}},counterpartyUser:{select:{aureviaExchangeId:true}}},
				orderBy:{createdAt:'desc'},
				take:100,
			}),
			db.walletSchedule.findMany({
				where:{userId:user.id,accountMode:profile.accountMode},
				include:{payee:{select:{name:true,code:true}},counterpartyUser:{select:{aureviaExchangeId:true}}},
				orderBy:{createdAt:'desc'},
				take:100,
			}),
		]);
		return NextResponse.json(jsonSafe({
			accountMode:profile.accountMode,
			operations:operations.map(operation=>({
				id:operation.id,
				type:operation.type,
				status:operation.status,
				direction:operation.type==='REFUND'||operation.type==='REVERSAL'||operation.counterpartyUserId===user.id?'IN':'OUT',
				amount:operation.amount,
				feeAmount:operation.feeAmount,
				currency:operation.currency,
				reference:operation.reference,
				description:operation.description,
				failureCode:operation.failureCode,
				createdAt:operation.createdAt,
				ledgerTransactionId:operation.ledgerTransactionId,
				counterpartyExchangeId:operation.userId===user.id?operation.counterpartyUser?.aureviaExchangeId:operation.user.aureviaExchangeId,
				payee:operation.payee,
			})),
			schedules:schedules.map(schedule=>({
				id:schedule.id,type:schedule.type,frequency:schedule.frequency,amount:schedule.amount,currency:schedule.currency,
				fixedFee:schedule.fixedFee,feePercent:schedule.feePercent,description:schedule.description,
				nextRunAt:schedule.nextRunAt,endsAt:schedule.endsAt,maximumRuns:schedule.maximumRuns,
				runCount:schedule.runCount,active:schedule.active,lastExecutedAt:schedule.lastExecutedAt,
				counterpartyExchangeId:schedule.counterpartyUser?.aureviaExchangeId,payee:schedule.payee,
			})),
		}),{headers:{'Cache-Control':'private, no-store'}});
	}catch(error){
		const authStatus=authFailureStatus(error);
		if(authStatus)return NextResponse.json({error:authStatus===401?'Unauthorized':'Forbidden'},{status:authStatus});
		console.error('Wallet operation history unavailable.',error instanceof Error?error.name:'UnknownError');
		return NextResponse.json({error:'Wallet operation history is temporarily unavailable.'},{status:503,headers:{'Cache-Control':'private, no-store'}});
	}
}

export async function POST(request:Request){
	try{
		if(!isAllowedMutationOrigin(request))return NextResponse.json({error:'Cross-origin request rejected.'},{status:403});
		const user=await requireUser();
		const profile=await db.user.findUnique({where:{id:user.id},select:{accountMode:true,status:true,role:true,accountRestricted:true}});
		if(!profile||profile.status!=='ACTIVE'||profile.role!=='USER'||profile.accountRestricted)return NextResponse.json({error:'Wallet account is unavailable.'},{status:403});
		if(profile.accountMode!==user.accountMode||![AccountMode.DEMO,AccountMode.REAL].includes(profile.accountMode)){
			return NextResponse.json({error:'Your wallet mode changed. Refresh and try again.'},{status:409});
		}
		const input=schema.parse(await request.json());
		if(!isUserWalletOperationType(input.type))return NextResponse.json({error:'This wallet operation is not available.'},{status:400});
		const idempotencyKey=request.headers.get('Idempotency-Key')||'';
		if(!/^[A-Za-z0-9_-]{12,128}$/.test(idempotencyKey))return NextResponse.json({error:'A valid idempotency key is required.'},{status:400});
		await distributedRateLimit(`wallet-operation:${user.id}`,20,60_000);
		let counterpartyUserId:string|undefined;
		if(input.type===WalletOperationType.TRANSFER){
			const recipient=await db.user.findUnique({where:{aureviaExchangeId:input.recipientExchangeId},select:{id:true}});
			if(!recipient)return NextResponse.json({error:'The Aurevia wallet recipient is unavailable.'},{status:404});
			counterpartyUserId=recipient.id;
		}
		let result:Awaited<ReturnType<typeof createWalletOperation>>|undefined;
		for(let attempt=0;attempt<3;attempt++){
			try{
				result=await db.$transaction(tx=>createWalletOperation(tx,{
					userId:user.id,
					accountMode:profile.accountMode,
					type:input.type,
					amount:input.amount,
					currency:input.currency,
					idempotencyKey,
					expectedFeeAmount:input.expectedFeeAmount,
					counterpartyUserId,
					payeeId:input.payeeId,
				}),{isolationLevel:Prisma.TransactionIsolationLevel.Serializable,maxWait:5_000,timeout:15_000});
				break;
			}catch(error){
				if(!(error instanceof Prisma.PrismaClientKnownRequestError)||error.code!=='P2034'||attempt===2)throw error;
				await new Promise(resolve=>setTimeout(resolve,25*(attempt+1)));
			}
		}
		if(!result)throw new Error('WALLET_OPERATION_INCOMPLETE');
		return NextResponse.json({operation:safeOperation(result.operation),replayed:result.replayed},{status:result.replayed?200:201,headers:{'Cache-Control':'private, no-store'}});
	}catch(error){
		const authStatus=authFailureStatus(error);
		if(authStatus)return NextResponse.json({error:authStatus===401?'Unauthorized':'Forbidden'},{status:authStatus});
		if(error instanceof ZodError)return NextResponse.json({error:'Check the payment target, amount, currency, and fee quote.'},{status:400});
		if(error instanceof WalletOperationError){
			const status=error.code==='INSUFFICIENT_AVAILABLE_BALANCE'||error.code==='AMOUNT_OUT_OF_RANGE'?400:
				error.code==='DAILY_LIMIT_EXCEEDED'?429:
				['WALLET_ACCOUNT_UNAVAILABLE','RECIPIENT_UNAVAILABLE','PAYEE_UNAVAILABLE'].includes(error.code)?403:
				['IDEMPOTENCY_KEY_REUSED','ACCOUNT_MODE_CHANGED','FEE_POLICY_CHANGED','WALLET_OPERATION_DISABLED'].includes(error.code)?409:400;
			return NextResponse.json({error:error.code.replaceAll('_',' ').toLowerCase()},{status});
		}
		if(error instanceof Error&&error.message==='RATE_LIMITED')return NextResponse.json({error:'Too many wallet operations. Try again later.'},{status:429});
		if(error&&typeof error==='object'&&'code'in error&&String(error.code)==='P2002')return NextResponse.json({error:'This wallet operation was already received.'},{status:409});
		console.error('Wallet operation failed.',error instanceof Error?error.name:'UnknownError');
		return NextResponse.json({error:'Unable to complete the internal wallet operation.'},{status:503,headers:{'Cache-Control':'private, no-store'}});
	}
}
