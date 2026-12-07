import {AccountMode,Prisma,WalletOperationType} from '@prisma/client';
import {NextResponse} from 'next/server';
import {z,ZodError} from 'zod';
import {requireAdmin} from '@/lib/auth';
import {db} from '@/lib/db';
import {assertActiveBankAdmin} from '@/lib/platform-bank';

const configurableTypes=[
	WalletOperationType.TRANSFER,
	WalletOperationType.BILL_PAYMENT,
	WalletOperationType.MERCHANT_CHECKOUT,
	WalletOperationType.SUBSCRIPTION_PAYMENT,
	WalletOperationType.SCHEDULED_PAYMENT,
] as const;
const schema=z.object({
	accountMode:z.nativeEnum(AccountMode),
	operationType:z.enum(configurableTypes),
	currency:z.string().trim().toUpperCase().regex(/^[A-Z]{3}$/),
	enabled:z.boolean(),
	minimumAmount:z.number().positive().max(1_000_000_000),
	maximumAmount:z.number().positive().max(1_000_000_000),
	dailyLimit:z.number().positive().max(10_000_000_000),
	fixedFee:z.number().min(0).max(1_000_000_000),
	feePercent:z.number().min(0).max(100),
}).strict().superRefine((value,context)=>{
	if(value.maximumAmount<value.minimumAmount)context.addIssue({code:'custom',path:['maximumAmount'],message:'Maximum must be at least the minimum.'});
	if(value.dailyLimit<value.maximumAmount)context.addIssue({code:'custom',path:['dailyLimit'],message:'Daily limit must be at least the per-operation maximum.'});
});

export async function GET(){
	try{
		await requireAdmin();
		const policies=await db.walletPolicy.findMany({include:{updatedBy:{select:{name:true,email:true}}},orderBy:[{accountMode:'asc'},{currency:'asc'},{operationType:'asc'}]});
		return NextResponse.json({policies},{headers:{'Cache-Control':'private, no-store'}});
	}catch(error){
		if(error instanceof Error&&error.message==='UNAUTHORIZED')return NextResponse.json({error:'Unauthorized'},{status:401});
		return NextResponse.json({error:'Forbidden'},{status:403});
	}
}

export async function PUT(request:Request){
	try{
		const admin=await requireAdmin();
		const input=schema.parse(await request.json());
		const result=await db.$transaction(async tx=>{
			await assertActiveBankAdmin(tx,admin.id);
			const policy=await tx.walletPolicy.upsert({
				where:{accountMode_operationType_currency:{accountMode:input.accountMode,operationType:input.operationType,currency:input.currency}},
				create:{
					accountMode:input.accountMode,operationType:input.operationType,currency:input.currency,enabled:input.enabled,
					minimumAmount:new Prisma.Decimal(input.minimumAmount.toString()),
					maximumAmount:new Prisma.Decimal(input.maximumAmount.toString()),
					dailyLimit:new Prisma.Decimal(input.dailyLimit.toString()),
					fixedFee:new Prisma.Decimal(input.fixedFee.toString()),
					feePercent:new Prisma.Decimal(input.feePercent.toString()),
					updatedById:admin.id,
				},
				update:{
					enabled:input.enabled,
					minimumAmount:new Prisma.Decimal(input.minimumAmount.toString()),
					maximumAmount:new Prisma.Decimal(input.maximumAmount.toString()),
					dailyLimit:new Prisma.Decimal(input.dailyLimit.toString()),
					fixedFee:new Prisma.Decimal(input.fixedFee.toString()),
					feePercent:new Prisma.Decimal(input.feePercent.toString()),
					updatedById:admin.id,
				},
			});
			await tx.auditLog.create({data:{actorId:admin.id,action:'WALLET_POLICY_UPDATED',entity:'WALLET_POLICY',entityId:policy.id,metadata:{
				accountMode:policy.accountMode,operationType:policy.operationType,currency:policy.currency,enabled:policy.enabled,
				minimumAmount:policy.minimumAmount.toString(),maximumAmount:policy.maximumAmount.toString(),
				dailyLimit:policy.dailyLimit.toString(),fixedFee:policy.fixedFee.toString(),feePercent:policy.feePercent.toString(),
			}}});
			return policy;
		});
		return NextResponse.json({policy:result},{headers:{'Cache-Control':'private, no-store'}});
	}catch(error){
		if(error instanceof Error&&error.message==='UNAUTHORIZED')return NextResponse.json({error:'Unauthorized'},{status:401});
		if(error instanceof Error&&error.message==='ADMIN_ACCOUNT_REQUIRED')return NextResponse.json({error:'An active administrator account is required.'},{status:403});
		if(error instanceof ZodError)return NextResponse.json({error:'Check the wallet mode, type, currency, fee, and limit values.'},{status:400});
		console.error('Wallet policy update failed.',error instanceof Error?error.name:'UnknownError');
		return NextResponse.json({error:'Unable to update wallet policy.'},{status:503});
	}
}
