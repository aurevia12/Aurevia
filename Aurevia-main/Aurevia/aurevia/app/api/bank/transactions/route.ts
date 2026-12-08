import {AccountMode,EntryType,Prisma,UserStatus,WalletOperationStatus} from '@prisma/client';
import {NextResponse} from 'next/server';
import {z} from 'zod';
import {requireUser} from '@/lib/auth';
import {db} from '@/lib/db';
import {balance,ensureUserLedger} from '@/lib/ledger';
import {jsonSafe} from '@/lib/serializers';

const pageSize=20;
const pageSchema=z.coerce.number().int().min(1).max(1_000_000);
const searchSchema=z.string().trim().max(100);
const typeSchema=z.enum(['ALL',EntryType.DEBIT,EntryType.CREDIT]);
const statusSchema=z.enum(['ALL','COMPLETED','REVERSED']);
const dateSchema=z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine(value=>{
	const date=new Date(`${value}T00:00:00.000Z`);
	return Number.isFinite(date.getTime())&&date.toISOString().slice(0,10)===value;
});

function dateRange(params:URLSearchParams){
	const fromValue=params.get('from')||'';
	const toValue=params.get('to')||'';
	const from=fromValue?dateSchema.safeParse(fromValue):null;
	const to=toValue?dateSchema.safeParse(toValue):null;
	if(from?.success===false||to?.success===false)return null;
	const fromDate=from?.success?new Date(`${from.data}T00:00:00.000Z`):undefined;
	const toDate=to?.success?new Date(`${to.data}T23:59:59.999Z`):undefined;
	if(fromDate&&toDate&&fromDate>toDate)return null;
	return fromDate||toDate?{...(fromDate?{gte:fromDate}:{}),...(toDate?{lte:toDate}:{})}:undefined;
}

export async function GET(request:Request){
	try{
		const user=await requireUser();
		const profile=await db.user.findUnique({where:{id:user.id},select:{accountMode:true,status:true,role:true}});
		if(!profile||profile.status!==UserStatus.ACTIVE||profile.role!=='USER')return NextResponse.json({error:'This account is unavailable.'},{status:403});
		if(profile.accountMode!==AccountMode.REAL)return NextResponse.json({error:'Aurevia Bank is available in REAL mode only.'},{status:403});
		const params=new URL(request.url).searchParams;
		const parsedPage=pageSchema.safeParse(params.get('page')??'1');
		const parsedSearch=searchSchema.safeParse(params.get('search')??'');
		const parsedType=typeSchema.safeParse(params.get('type')??'ALL');
		const parsedStatus=statusSchema.safeParse(params.get('status')??'ALL');
		const createdAt=dateRange(params);
		if(!parsedPage.success||!parsedSearch.success||!parsedType.success||!parsedStatus.success||createdAt===null){
			return NextResponse.json({error:'Invalid statement page or filter.'},{status:400});
		}

		const account=await ensureUserLedger(db,user.id,AccountMode.REAL,'USD');
		const conditions:Prisma.LedgerTransactionWhereInput[]=[
			{accountMode:AccountMode.REAL,entries:{some:{accountId:account.id}}},
		];
		if(parsedSearch.data)conditions.push({OR:[
			{reference:{contains:parsedSearch.data,mode:'insensitive'}},
			{description:{contains:parsedSearch.data,mode:'insensitive'}},
		]});
		if(parsedType.data!=='ALL')conditions.push({entries:{some:{accountId:account.id,type:parsedType.data}}});
		if(createdAt)conditions.push({createdAt});
		if(parsedStatus.data==='REVERSED')conditions.push({walletOperation:{is:{status:WalletOperationStatus.REVERSED}}});
		if(parsedStatus.data==='COMPLETED')conditions.push({OR:[
			{walletOperation:{is:null}},
			{walletOperation:{is:{status:WalletOperationStatus.COMPLETED}}},
		]});
		const where:Prisma.LedgerTransactionWhereInput={AND:conditions};
		const [count,transactions,accountRecord,currentBalance]=await Promise.all([
			db.ledgerTransaction.count({where}),
			db.ledgerTransaction.findMany({
				where,
				orderBy:[{createdAt:'desc'},{id:'desc'}],
				skip:(parsedPage.data-1)*pageSize,
				take:pageSize,
				include:{
					entries:{where:{accountId:account.id},select:{type:true,amount:true,account:{select:{currency:true}}}},
					walletOperation:{select:{type:true,status:true,payee:{select:{name:true}},counterpartyUser:{select:{name:true,email:true}}}},
					bankOperation:{select:{type:true,sourceClassification:true}},
					cryptoDeposit:{select:{asset:true,network:true}},
				},
			}),
			db.ledgerAccount.findUniqueOrThrow({where:{id:account.id},select:{startingBalance:true,currency:true}}),
			balance(db,account.id,'USD'),
		]);
		const runningBalanceAvailable=!parsedSearch.data&&parsedType.data==='ALL'&&parsedStatus.data==='ALL'&&!createdAt;
		const latest=transactions[0];
		let runningBalance=accountRecord.startingBalance.plus(currentBalance);
		if(latest&&runningBalanceAvailable){
			const laterEntries=await db.ledgerEntry.groupBy({
				by:['type'],
				where:{
					accountId:account.id,
					transaction:{is:{OR:[
						{createdAt:{gt:latest.createdAt}},
						{createdAt:latest.createdAt,id:{gt:latest.id}},
					]}},
				},
				_sum:{amount:true},
			});
			const laterImpact=laterEntries.reduce((net,row)=>row.type===EntryType.CREDIT
				?net.plus(row._sum.amount??0)
				:net.minus(row._sum.amount??0),new Prisma.Decimal(0));
			runningBalance=runningBalance.minus(laterImpact);
		}
		const pageTransactions=transactions.map(transaction=>{
			const entries=transaction.entries.map(entry=>({...entry,currency:entry.account.currency.toUpperCase()}));
			const impact=entries.reduce((net,entry)=>entry.type===EntryType.CREDIT
				?net.plus(entry.amount)
				:net.minus(entry.amount),new Prisma.Decimal(0));
			const rowBalance=runningBalanceAvailable?runningBalance:null;
			if(runningBalanceAvailable)runningBalance=runningBalance.minus(impact);
			const category=transaction.walletOperation?.type
				??transaction.bankOperation?.sourceClassification
				??(transaction.cryptoDeposit?`CRYPTO_DEPOSIT_${transaction.cryptoDeposit.asset}_${transaction.cryptoDeposit.network}`:'INTERNAL_LEDGER');
			const status=transaction.walletOperation?.status===WalletOperationStatus.REVERSED?'REVERSED':'COMPLETED';
			return {id:transaction.id,reference:transaction.reference,description:transaction.description,createdAt:transaction.createdAt,entries,category,status,runningBalance:rowBalance};
		});
		const pageCount=Math.max(1,Math.ceil(count/pageSize));
		return NextResponse.json(jsonSafe({
			transactions:pageTransactions,
			filters:{search:parsedSearch.data,type:parsedType.data,status:parsedStatus.data,from:params.get('from')||'',to:params.get('to')||''},
			page:parsedPage.data,pageSize,pageCount,totalCount:count,currency:accountRecord.currency.toUpperCase(),runningBalanceAvailable,
		}),{headers:{'Cache-Control':'private, no-store'}});
	}catch(error){
		if(error instanceof Error&&error.message==='UNAUTHORIZED')return NextResponse.json({error:'Unauthorized'},{status:401});
		console.error('Aurevia Bank transactions unavailable.',error instanceof Error?error.name:'UnknownError');
		return NextResponse.json({error:'Transaction history is temporarily unavailable.'},{status:503,headers:{'Cache-Control':'private, no-store'}});
	}
}
