import {AccountMode,CryptoDepositStatus,FundingStatus,FundingType,Prisma} from '@prisma/client';
import {NextResponse} from 'next/server';
import {requireFinancialReviewer} from '@/lib/auth';
import {db} from '@/lib/db';
import {jsonSafe} from '@/lib/serializers';

export async function GET(){
	try{
		const reviewer=await requireFinancialReviewer();
		if(reviewer.role!=='REVIEWER')return NextResponse.json({error:'Reviewer access is required.'},{status:403});
		const [deposits,withdrawalApprovals,withdrawalCompletions,bankOperations,cryptoDeposits]=await Promise.all([
			db.fundingRequest.findMany({
				where:{type:FundingType.DEPOSIT,accountMode:AccountMode.REAL,status:{in:[FundingStatus.PENDING,FundingStatus.PENDING_REVIEW]},approvalInitiatedById:{not:null}},
				orderBy:{createdAt:'asc'},take:100,
				select:{id:true,type:true,status:true,amount:true,currency:true,createdAt:true,approvalInitiatedById:true,user:{select:{name:true,email:true}},approvalInitiatedBy:{select:{name:true,email:true}}},
			}),
			db.fundingRequest.findMany({
				where:{type:FundingType.WITHDRAWAL,accountMode:AccountMode.REAL,status:{in:[FundingStatus.PENDING,FundingStatus.PENDING_REVIEW]},approvalInitiatedById:{not:null}},
				orderBy:{createdAt:'asc'},take:100,
				select:{id:true,type:true,status:true,amount:true,currency:true,createdAt:true,approvalInitiatedById:true,user:{select:{name:true,email:true}},approvalInitiatedBy:{select:{name:true,email:true}}},
			}),
			db.fundingRequest.findMany({
				where:{type:FundingType.WITHDRAWAL,accountMode:AccountMode.REAL,status:FundingStatus.PROCESSING,completionInitiatedById:{not:null},completionProcessingReference:{startsWith:'INTERNAL_LEDGER:'}},
				orderBy:{createdAt:'asc'},take:100,
				select:{id:true,type:true,status:true,amount:true,currency:true,createdAt:true,completionInitiatedById:true,completionInitiatedBy:{select:{name:true,email:true}},user:{select:{name:true,email:true}}},
			}),
			db.bankOperation.findMany({
				where:{status:'PENDING',initiatedById:{not:null}},
				orderBy:{createdAt:'asc'},take:100,
				select:{id:true,reference:true,type:true,direction:true,status:true,amount:true,currency:true,sourceClassification:true,reason:true,createdAt:true,initiatedById:true,initiatedBy:{select:{name:true,email:true}},user:{select:{name:true,email:true}}},
			}),
			db.cryptoDeposit.findMany({
				where:{status:CryptoDepositStatus.VERIFIED,approvalInitiatedById:{not:null}},
				orderBy:{createdAt:'asc'},take:100,
				select:{id:true,asset:true,network:true,status:true,creditedUsdAmount:true,feeUsdAmount:true,createdAt:true,approvalInitiatedById:true,approvalInitiatedBy:{select:{name:true,email:true}},user:{select:{name:true,email:true}}},
			}),
		]);
		return NextResponse.json(jsonSafe({
			deposits:deposits.map(request=>({kind:'FUNDING_DEPOSIT',stage:'APPROVAL',...request})),
			withdrawalApprovals:withdrawalApprovals.map(request=>({kind:'WITHDRAWAL',stage:'APPROVAL',...request})),
			withdrawalCompletions:withdrawalCompletions.map(request=>({kind:'WITHDRAWAL',stage:'COMPLETION',...request})),
			bankOperations,
			cryptoDeposits:cryptoDeposits.map(deposit=>({
				...deposit,
				grossUsdAmount:(deposit.creditedUsdAmount??new Prisma.Decimal(0)).plus(deposit.feeUsdAmount??new Prisma.Decimal(0)),
			})),
		}),{headers:{'Cache-Control':'private, no-store'}});
	}catch(error){
		if(error instanceof Error&&error.message==='UNAUTHORIZED')return NextResponse.json({error:'Unauthorized'},{status:401});
		if(error instanceof Error&&error.message==='FORBIDDEN')return NextResponse.json({error:'Forbidden'},{status:403});
		console.error('Financial review queue unavailable.',error instanceof Error?error.name:'UnknownError');
		return NextResponse.json({error:'Financial reviews are temporarily unavailable.'},{status:503,headers:{'Cache-Control':'private, no-store'}});
	}
}
