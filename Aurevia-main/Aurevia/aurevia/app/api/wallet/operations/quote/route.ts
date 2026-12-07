import {AccountMode,WalletOperationType} from '@prisma/client';
import {NextResponse} from 'next/server';
import {z,ZodError} from 'zod';
import {authFailureStatus,requireUser} from '@/lib/auth';
import {db} from '@/lib/db';
import {jsonSafe} from '@/lib/serializers';
import {getWalletOperationQuote,isUserWalletOperationType,WalletOperationError} from '@/lib/wallet-operations';

const schema=z.object({
	type:z.nativeEnum(WalletOperationType),
	amount:z.union([z.number(),z.string().trim().min(1)]),
	currency:z.string().trim().length(3),
}).strict();

export async function POST(request:Request){
	try{
		const user=await requireUser();
		const profile=await db.user.findUnique({where:{id:user.id},select:{id:true,role:true,status:true,accountMode:true,accountRestricted:true}});
		if(!profile||profile.role!=='USER'||profile.status!=='ACTIVE'||profile.accountRestricted){
			return NextResponse.json({error:'Wallet account is unavailable.'},{status:403});
		}
		if(profile.accountMode!==user.accountMode||![AccountMode.DEMO,AccountMode.REAL].includes(profile.accountMode)){
			return NextResponse.json({error:'Your wallet mode changed. Refresh and try again.'},{status:409});
		}
		const input=schema.parse(await request.json());
		if(!isUserWalletOperationType(input.type)&&input.type!==WalletOperationType.SCHEDULED_PAYMENT){
			return NextResponse.json({error:'This wallet operation is not available.'},{status:400});
		}
		const quote=await db.$transaction(tx=>getWalletOperationQuote(tx,{
			accountMode:profile.accountMode,
			type:input.type,
			amount:input.amount,
			currency:input.currency,
		}));
		return NextResponse.json(jsonSafe(quote),{headers:{'Cache-Control':'private, no-store'}});
	}catch(error){
		const authStatus=authFailureStatus(error);
		if(authStatus)return NextResponse.json({error:authStatus===401?'Unauthorized':'Forbidden'},{status:authStatus});
		if(error instanceof ZodError)return NextResponse.json({error:'Enter a valid payment amount and currency.'},{status:400});
		if(error instanceof WalletOperationError){
			const status=['WALLET_OPERATION_DISABLED','AMOUNT_OUT_OF_RANGE'].includes(error.code)?409:400;
			return NextResponse.json({error:error.code.replaceAll('_',' ').toLowerCase()},{status});
		}
		console.error('Wallet payment quote unavailable.',error instanceof Error?error.name:'UnknownError');
		return NextResponse.json({error:'Unable to calculate wallet payment fees.'},{status:503,headers:{'Cache-Control':'private, no-store'}});
	}
}
