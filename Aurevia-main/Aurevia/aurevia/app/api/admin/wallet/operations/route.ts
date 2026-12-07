import {AccountMode,EntryType,Prisma,WalletOperationStatus} from '@prisma/client';
import {NextResponse} from 'next/server';
import {z,ZodError} from 'zod';
import {requireAdmin} from '@/lib/auth';
import {db} from '@/lib/db';
import {assertActiveBankAdmin} from '@/lib/platform-bank';
import {refundWalletOperation,WalletOperationError} from '@/lib/wallet-operations';

const querySchema=z.object({
	mode:z.nativeEnum(AccountMode).optional(),
	currency:z.string().trim().toUpperCase().regex(/^[A-Z]{3}$/).optional(),
	status:z.nativeEnum(WalletOperationStatus).optional(),
	page:z.coerce.number().int().min(1).max(10_000).default(1),
});
const actionSchema=z.discriminatedUnion('action',[
	z.object({action:z.literal('REFUND'),operationId:z.string().min(1).max(64),reason:z.string().trim().min(3).max(300)}).strict(),
	z.object({action:z.literal('RECONCILE'),accountMode:z.nativeEnum(AccountMode),currency:z.string().trim().toUpperCase().regex(/^[A-Z]{3}$/).optional(),from:z.string().datetime({offset:true}),to:z.string().datetime({offset:true})}).strict(),
]);
const pageSize=100;

export async function GET(request:Request){
	try{
		await requireAdmin();
		const parsed=querySchema.safeParse(Object.fromEntries(new URL(request.url).searchParams.entries()));
		if(!parsed.success)return NextResponse.json({error:'Invalid wallet report filters.'},{status:400});
		const input=parsed.data;
		const where:Prisma.WalletOperationWhereInput={
			...(input.mode?{accountMode:input.mode}:{}),
			...(input.currency?{currency:input.currency}:{}),
			...(input.status?{status:input.status}:{}),
		};
		const [totalCount,rows,totals]=await Promise.all([
			db.walletOperation.count({where}),
			db.walletOperation.findMany({
				where,
				select:{id:true,userId:true,counterpartyUserId:true,payeeId:true,accountMode:true,type:true,status:true,amount:true,feeAmount:true,currency:true,reference:true,description:true,failureCode:true,ledgerTransactionId:true,reversalOfId:true,createdAt:true,payee:{select:{code:true,name:true,type:true}}},
				orderBy:{createdAt:'desc'},skip:(input.page-1)*pageSize,take:pageSize,
			}),
			db.walletOperation.groupBy({by:['accountMode','type','status','currency'],where,_count:{id:true},_sum:{amount:true,feeAmount:true}}),
		]);
		return NextResponse.json({operations:rows,summary:totals,totalCount,page:input.page,pageSize,pageCount:Math.max(1,Math.ceil(totalCount/pageSize))},{headers:{'Cache-Control':'private, no-store'}});
	}catch(error){
		if(error instanceof Error&&error.message==='UNAUTHORIZED')return NextResponse.json({error:'Unauthorized'},{status:401});
		return NextResponse.json({error:'Forbidden'},{status:403});
	}
}

export async function POST(request:Request){
	try{
		const admin=await requireAdmin();
		const input=actionSchema.parse(await request.json());
		if(input.action==='REFUND'){
			const idempotencyKey=request.headers.get('Idempotency-Key')||'';
			if(!/^[A-Za-z0-9_-]{12,128}$/.test(idempotencyKey))return NextResponse.json({error:'A valid idempotency key is required.'},{status:400});
			const result=await db.$transaction(async tx=>{
				await assertActiveBankAdmin(tx,admin.id);
				return refundWalletOperation(tx,{operationId:input.operationId,adminId:admin.id,idempotencyKey,reason:input.reason});
			},{isolationLevel:Prisma.TransactionIsolationLevel.Serializable,maxWait:5_000,timeout:20_000});
			return NextResponse.json({operation:result.operation,replayed:result.replayed},{status:result.replayed?200:201,headers:{'Cache-Control':'private, no-store'}});
		}
		const from=new Date(input.from);
		const to=new Date(input.to);
		if(from>=to||to.getTime()-from.getTime()>90*24*60*60_000)return NextResponse.json({error:'Choose a report period of up to 90 days.'},{status:400});
		const report=await db.$transaction(async tx=>{
			await assertActiveBankAdmin(tx,admin.id);
			const where:Prisma.LedgerTransactionWhereInput={
				accountMode:input.accountMode,
				createdAt:{gte:from,lte:to},
				...(input.currency?{entries:{some:{account:{currency:input.currency}}}}:{}),
			};
			const count=await tx.ledgerTransaction.count({where});
			if(count>10_000)throw new WalletOperationError('REPORT_RANGE_TOO_LARGE');
			const transactions=await tx.ledgerTransaction.findMany({
				where,
				select:{id:true,reference:true,createdAt:true,entries:{select:{type:true,amount:true,account:{select:{currency:true}}}}},
				orderBy:{createdAt:'asc'},
				take:10_000,
			});
			const mismatches:Array<{reference:string;currency:string;debits:string;credits:string}>=[];
			for(const transaction of transactions){
				const currencies=new Set(transaction.entries.map(entry=>entry.account.currency.toUpperCase()));
				for(const currency of currencies){
					const entries=transaction.entries.filter(entry=>entry.account.currency.toUpperCase()===currency);
					const debits=entries.filter(entry=>entry.type===EntryType.DEBIT).reduce((sum,entry)=>sum.plus(entry.amount),new Prisma.Decimal(0));
					const credits=entries.filter(entry=>entry.type===EntryType.CREDIT).reduce((sum,entry)=>sum.plus(entry.amount),new Prisma.Decimal(0));
					if(!debits.equals(credits))mismatches.push({reference:transaction.reference,currency,debits:debits.toString(),credits:credits.toString()});
				}
			}
			const report={accountMode:input.accountMode,currency:input.currency??null,from:from.toISOString(),to:to.toISOString(),transactionCount:transactions.length,balancedCount:transactions.length-mismatches.length,mismatchCount:mismatches.length,mismatches:mismatches.slice(0,100),complete:count===transactions.length};
			await tx.auditLog.create({data:{actorId:admin.id,action:'WALLET_LEDGER_RECONCILIATION',entity:'WALLET_RECONCILIATION',entityId:`${input.accountMode}:${input.currency??'ALL'}:${from.toISOString()}`,metadata:report}});
			return report;
		},{isolationLevel:Prisma.TransactionIsolationLevel.Serializable,maxWait:5_000,timeout:30_000});
		return NextResponse.json({report},{headers:{'Cache-Control':'private, no-store'}});
	}catch(error){
		if(error instanceof Error&&error.message==='UNAUTHORIZED')return NextResponse.json({error:'Unauthorized'},{status:401});
		if(error instanceof Error&&error.message==='ADMIN_ACCOUNT_REQUIRED')return NextResponse.json({error:'An active administrator account is required.'},{status:403});
		if(error instanceof ZodError)return NextResponse.json({error:'Check the reconciliation or refund details.'},{status:400});
		if(error instanceof WalletOperationError){
			const status=error.code==='REPORT_RANGE_TOO_LARGE'?413:
				['WALLET_OPERATION_NOT_FOUND'].includes(error.code)?404:
				['REFUND_FUNDS_UNAVAILABLE','WALLET_OPERATION_ALREADY_REVERSED','WALLET_OPERATION_NOT_REFUNDABLE'].includes(error.code)?409:400;
			return NextResponse.json({error:error.code.replaceAll('_',' ').toLowerCase()},{status});
		}
		if(error&&typeof error==='object'&&'code'in error&&String(error.code)==='P2002')return NextResponse.json({error:'This refund was already recorded.'},{status:409});
		console.error('Admin wallet operation failed.',error instanceof Error?error.name:'UnknownError');
		return NextResponse.json({error:'Unable to complete the wallet operation.'},{status:503});
	}
}
