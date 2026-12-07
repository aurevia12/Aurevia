import {AccountMode} from '@prisma/client';
import {NextResponse} from 'next/server';
import {authFailureStatus,requireUser} from '@/lib/auth';
import {db} from '@/lib/db';

export async function GET(){
	try{
		const user=await requireUser();
		const profile=await db.user.findUnique({where:{id:user.id},select:{accountMode:true,status:true,role:true}});
		if(!profile||profile.status!=='ACTIVE'||profile.role!=='USER'||profile.accountMode!==user.accountMode){
			return NextResponse.json({error:'Wallet account is unavailable.'},{status:403});
		}
		if(![AccountMode.DEMO,AccountMode.REAL].includes(profile.accountMode))return NextResponse.json({error:'Wallet mode is unavailable.'},{status:409});
		const payees=await db.walletPayee.findMany({
			where:{active:true},
			select:{id:true,code:true,name:true,type:true,countryCode:true,currencies:true},
			orderBy:[{countryCode:'asc'},{name:'asc'}],
		});
		return NextResponse.json({payees},{headers:{'Cache-Control':'private, no-store'}});
	}catch(error){
		const status=authFailureStatus(error);
		if(status)return NextResponse.json({error:status===401?'Unauthorized':'Forbidden'},{status});
		console.error('Internal wallet payees unavailable.',error instanceof Error?error.name:'UnknownError');
		return NextResponse.json({error:'Internal wallet payees are temporarily unavailable.'},{status:503});
	}
}
