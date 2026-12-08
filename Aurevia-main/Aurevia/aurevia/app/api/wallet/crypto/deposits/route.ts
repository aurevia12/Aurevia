import {NextResponse} from 'next/server';
import {AccountMode,CryptoDepositStatus,Prisma} from '@prisma/client';
import {z,ZodError} from 'zod';
import {requireUser} from '@/lib/auth';
import {db} from '@/lib/db';
import {isAllowedMutationOrigin} from '@/lib/request-security';
import {distributedRateLimit} from '@/lib/distributed-rate-limit';
import {writeSecurityEvent} from '@/lib/structured-security';
import {isCryptoAutoCreditEnabled} from '@/lib/crypto-deposit';

const schema=z.object({
	addressId:z.string().min(1).max(64),
	amount:z.number().finite().positive().max(100000000),
	intendedUsdAmount:z.number().finite().positive().max(100000000).optional(),
	transactionHash:z.string().trim().regex(/^[A-Za-z0-9]{8,256}$/).optional(),
	submittedMemo:z.string().trim().max(128).optional(),
	note:z.string().trim().max(500).optional(),
}).strict();

export async function GET(){
	try{
		const user=await requireUser();
		const deposits=await db.cryptoDeposit.findMany({where:{userId:user.id},orderBy:{createdAt:'desc'},take:100,include:{addressRecord:{select:{displayName:true,status:true}}}});
		return NextResponse.json({deposits},{headers:{'Cache-Control':'private, no-store'}});
	}catch(error){
		if(error instanceof Error&&error.message==='UNAUTHORIZED')return NextResponse.json({error:'Unauthorized'},{status:401});
		return NextResponse.json({error:'Forbidden'},{status:403});
	}
}

export async function POST(request:Request){
	try{
		if(isCryptoAutoCreditEnabled())return NextResponse.json({error:'Automatic crypto deposit crediting is disabled.'},{status:403});
		if(!isAllowedMutationOrigin(request)){
			await writeSecurityEvent({type:'ORIGIN_REJECTED',action:'CRYPTO_DEPOSIT_ORIGIN_REJECTED',entity:'CRYPTO_DEPOSIT',alert:true,metadata:{origin:request.headers.get('origin')}});
			return NextResponse.json({error:'Cross-origin request rejected.'},{status:403});
		}
		const user=await requireUser();
		const idempotencyKey=request.headers.get('Idempotency-Key')||'';
		if(!/^[A-Za-z0-9_-]{12,128}$/.test(idempotencyKey))return NextResponse.json({error:'A valid idempotency key is required.'},{status:400});
		await distributedRateLimit(`crypto-deposit:${user.id}`,10,60*60_000);
		const input=schema.parse(await request.json());
		const result=await db.$transaction(async tx=>{
			const duplicate=await tx.cryptoDeposit.findUnique({where:{idempotencyKey}});
			if(duplicate){
				if(duplicate.userId!==user.id)throw new Error('IDEMPOTENCY_KEY_REUSED');
				return {deposit:duplicate,replayed:true};
			}
			const currentUser=await tx.user.findUnique({where:{id:user.id},select:{accountMode:true,status:true,depositEnabled:true}});
			if(!currentUser||currentUser.status!=='ACTIVE'||currentUser.accountMode!==AccountMode.REAL||!currentUser.depositEnabled)throw new Error('CRYPTO_DEPOSITS_DISABLED');
			const address=await tx.cryptoDepositAddress.findUnique({where:{id:input.addressId}});
			if(!address||address.status!=='ACTIVE')throw new Error('CRYPTO_ADDRESS_UNAVAILABLE');
			if(new Prisma.Decimal(input.amount).lt(address.minimumAmount))throw new Error('CRYPTO_DEPOSIT_BELOW_MINIMUM');
			if(address.uniqueMemoRequired&&!input.submittedMemo?.trim())throw new Error('CRYPTO_UNIQUE_MEMO_REQUIRED');
			if(input.transactionHash){
				const existingHash=await tx.cryptoDeposit.findUnique({where:{transactionHash:input.transactionHash}});
				if(existingHash)throw new Error('CRYPTO_TRANSACTION_ALREADY_SUBMITTED');
			}
			const status=input.transactionHash?CryptoDepositStatus.PENDING_VERIFICATION:CryptoDepositStatus.SUBMITTED;
			const deposit=await tx.cryptoDeposit.create({data:{
				userId:user.id,addressId:address.id,asset:address.asset,network:address.network,
				receivingAddress:address.address,memo:address.memo,submittedMemo:input.submittedMemo||null,
				amount:new Prisma.Decimal(input.amount),intendedUsdAmount:input.intendedUsdAmount!==undefined?new Prisma.Decimal(input.intendedUsdAmount):null,
				transactionHash:input.transactionHash||null,confirmations:0,requiredConfirmations:address.requiredConfirmations,
				status,idempotencyKey,userNote:input.note||null,
			}});
			await tx.auditLog.create({data:{actorId:user.id,action:'CRYPTO_DEPOSIT_SUBMITTED',entity:'CRYPTO_DEPOSIT',entityId:deposit.id,metadata:{addressId:address.id,asset:address.asset,network:address.network,receivingAddress:address.address,hasMemo:Boolean(address.memo||input.submittedMemo),transactionHashSubmitted:Boolean(input.transactionHash),amount:deposit.amount.toString(),status,automaticBlockchainVerification:false}}});
			return {deposit,replayed:false};
		},{isolationLevel:Prisma.TransactionIsolationLevel.Serializable,maxWait:5_000,timeout:15_000});
		return NextResponse.json({deposit:result.deposit,replayed:result.replayed},{status:result.replayed?200:201,headers:{'Cache-Control':'private, no-store'}});
	}catch(error){
		if(error instanceof ZodError)return NextResponse.json({error:'Check the crypto deposit details.'},{status:400});
		if(error instanceof Error&&error.message==='UNAUTHORIZED')return NextResponse.json({error:'Unauthorized'},{status:401});
		if(error instanceof Error&&error.message==='CRYPTO_DEPOSITS_DISABLED')return NextResponse.json({error:'Crypto deposits are available only for an enabled REAL account.'},{status:403});
		if(error instanceof Error&&error.message==='CRYPTO_ADDRESS_UNAVAILABLE')return NextResponse.json({error:'That receiving address is unavailable.'},{status:404});
		if(error instanceof Error&&error.message==='CRYPTO_DEPOSIT_BELOW_MINIMUM')return NextResponse.json({error:'The submitted amount is below this address minimum.'},{status:400});
		if(error instanceof Error&&error.message==='CRYPTO_UNIQUE_MEMO_REQUIRED')return NextResponse.json({error:'A unique memo or destination tag is required for this address.'},{status:400});
		if(error instanceof Error&&error.message==='CRYPTO_TRANSACTION_ALREADY_SUBMITTED')return NextResponse.json({error:'That transaction hash has already been submitted.'},{status:409});
		if(error instanceof Error&&error.message==='IDEMPOTENCY_KEY_REUSED')return NextResponse.json({error:'This idempotency key was used for another account.'},{status:409});
		if(error&&typeof error==='object'&&'code'in error&&String(error.code)==='P2002')return NextResponse.json({error:'This deposit or transaction hash was already submitted.'},{status:409});
		return NextResponse.json({error:'Unable to submit the crypto deposit for review.'},{status:400});
	}
}
