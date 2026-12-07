import {AccountMode} from '@prisma/client';
import {NextResponse} from 'next/server';
import {authFailureStatus,requireUser} from '@/lib/auth';
import {db} from '@/lib/db';

function csvCell(value:string){
	return `"${value.replaceAll('"','""')}"`;
}

export async function GET(_request:Request,{params}:{params:Promise<{id:string}>}){
	try{
		const user=await requireUser();
		const {id}=await params;
		if(!id||id.length>64)return NextResponse.json({error:'Invalid ledger receipt.'},{status:400});
		const profile=await db.user.findUnique({where:{id:user.id},select:{accountMode:true,status:true,role:true}});
		if(!profile||profile.status!=='ACTIVE'||profile.role!=='USER'||profile.accountMode!==user.accountMode){
			return NextResponse.json({error:'Wallet account is unavailable.'},{status:403});
		}
		if(![AccountMode.DEMO,AccountMode.REAL].includes(profile.accountMode))return NextResponse.json({error:'Wallet mode is unavailable.'},{status:409});
		const transaction=await db.ledgerTransaction.findFirst({
			where:{id,accountMode:profile.accountMode,entries:{some:{account:{userId:user.id,accountMode:profile.accountMode}}}},
			select:{
				reference:true,description:true,accountMode:true,createdAt:true,
				entries:{where:{account:{userId:user.id,accountMode:profile.accountMode}},select:{type:true,amount:true,account:{select:{currency:true}}}},
			},
		});
		if(!transaction)return NextResponse.json({error:'Wallet ledger receipt not found.'},{status:404});
		const rows=[
			['Aurevia internal wallet receipt'],
			['Account mode',transaction.accountMode],
			['Reference',transaction.reference],
			['Description',transaction.description],
			['Recorded at',transaction.createdAt.toISOString()],
			['Entry type','Amount','Currency'],
			...transaction.entries.map(entry=>[entry.type,entry.amount.toString(),entry.account.currency.toUpperCase()]),
			['Notice','Internal ledger record only; not evidence of an external bank deposit or payment.'],
		];
		const body=rows.map(row=>row.map(csvCell).join(',')).join('\r\n');
		const safeReference=transaction.reference.replace(/[^A-Za-z0-9_-]/g,'-').slice(0,80);
		return new Response(body,{headers:{
			'Content-Type':'text/csv; charset=utf-8',
			'Content-Disposition':`attachment; filename="aurevia-wallet-receipt-${safeReference}.csv"`,
			'Cache-Control':'private, no-store',
			'X-Content-Type-Options':'nosniff',
		}});
	}catch(error){
		const status=authFailureStatus(error);
		if(status)return NextResponse.json({error:status===401?'Unauthorized':'Forbidden'},{status});
		console.error('Wallet ledger receipt unavailable.',error instanceof Error?error.name:'UnknownError');
		return NextResponse.json({error:'Wallet ledger receipt is temporarily unavailable.'},{status:503});
	}
}
