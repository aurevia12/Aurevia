import {NextResponse} from 'next/server';
import {requireUser} from '@/lib/auth';
import {db} from '@/lib/db';
import {SUPPORTED_CURRENCIES} from '@/lib/config/simulation';

export const dynamic='force-dynamic';

export async function GET(){
	try{
		const user=await requireUser();
		const currentUser=await db.user.findUnique({where:{id:user.id},select:{accountMode:true,status:true}});
		if(!currentUser||currentUser.status!=='ACTIVE')return NextResponse.json({error:'Wallet account is unavailable.'},{status:403});
		if(currentUser.accountMode==='DEMO')return NextResponse.json({
			accountMode:'DEMO',
			fundingStatus:'DEMO',
			simulationAvailable:true,
			supportedCurrencies:SUPPORTED_CURRENCIES,
			realFundingAvailable:false,
			realWithdrawalAvailable:false,
			manualDepositReviewAvailable:false,
			internalLedgerOnly:true,
		},{headers:{'Cache-Control':'private, no-store'}});
		return NextResponse.json({
			accountMode:'REAL',
			fundingStatus:'AVAILABLE',
			simulationAvailable:true,
			supportedCurrencies:SUPPORTED_CURRENCIES,
			realFundingAvailable:true,
			realWithdrawalAvailable:true,
			manualDepositReviewAvailable:true,
			internalLedgerOnly:true,
		},{headers:{'Cache-Control':'private, no-store'}});
	}catch(error){
		if(error instanceof Error&&error.message==='UNAUTHORIZED')return NextResponse.json({error:'Unauthorized'},{status:401});
		return NextResponse.json({error:'Internal wallet options are temporarily unavailable.'},{status:503,headers:{'Cache-Control':'private, no-store'}});
	}
}
