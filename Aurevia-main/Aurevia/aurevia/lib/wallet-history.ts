import {AccountMode,EntryType,Prisma} from '@prisma/client';
import {db} from '@/lib/db';

export async function getWalletLedgerActivity(userId:string,accountMode:AccountMode,take=100){
	const accounts=await db.ledgerAccount.findMany({
		where:{userId,accountMode},
		select:{id:true},
	});
	const accountIds=accounts.map(account=>account.id);
	if(!accountIds.length)return [];
	const transactions=await db.ledgerTransaction.findMany({
		where:{accountMode,entries:{some:{accountId:{in:accountIds}}}},
		orderBy:{createdAt:'desc'},
		take,
		select:{
			id:true,reference:true,description:true,createdAt:true,
			entries:{where:{accountId:{in:accountIds}},select:{type:true,amount:true,account:{select:{currency:true}}}},
		},
	});
	return transactions.flatMap(transaction=>{
		const currencies=[...new Set(transaction.entries.map(entry=>entry.account.currency.toUpperCase()))];
		return currencies.map(currency=>{
			const entries=transaction.entries.filter(entry=>entry.account.currency.toUpperCase()===currency);
			const credits=entries.filter(entry=>entry.type===EntryType.CREDIT).reduce((sum,entry)=>sum.plus(entry.amount),new Prisma.Decimal(0));
			const debits=entries.filter(entry=>entry.type===EntryType.DEBIT).reduce((sum,entry)=>sum.plus(entry.amount),new Prisma.Decimal(0));
			const net=credits.minus(debits);
			return {
				id:transaction.id,
				reference:transaction.reference,
				description:transaction.description,
				accountMode,
				currency,
				direction:net.gt(0)?'IN':net.lt(0)?'OUT':'MIXED',
				amount:Prisma.Decimal.max(credits,debits),
				netAmount:net,
				createdAt:transaction.createdAt,
			};
		});
	});
}
