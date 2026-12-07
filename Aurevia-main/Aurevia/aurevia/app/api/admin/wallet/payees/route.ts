import {WalletPayeeType} from '@prisma/client';
import {NextResponse} from 'next/server';
import {z,ZodError} from 'zod';
import {requireAdmin} from '@/lib/auth';
import {db} from '@/lib/db';
import {assertActiveBankAdmin} from '@/lib/platform-bank';

const payeeFields={
	code:z.string().trim().toUpperCase().regex(/^[A-Z0-9_-]{2,64}$/),
	name:z.string().trim().min(2).max(120),
	type:z.nativeEnum(WalletPayeeType),
	countryCode:z.string().trim().toUpperCase().regex(/^[A-Z]{2}$/),
	currencies:z.array(z.string().trim().toUpperCase().regex(/^[A-Z]{3}$/)).min(1).max(30),
};
const createSchema=z.object(payeeFields).strict().superRefine((value,context)=>{
	if(new Set(value.currencies).size!==value.currencies.length)context.addIssue({code:'custom',path:['currencies'],message:'Currencies must be unique.'});
});
const updateSchema=z.object({
	id:z.string().min(1).max(64),
	name:payeeFields.name.optional(),
	type:payeeFields.type.optional(),
	countryCode:payeeFields.countryCode.optional(),
	currencies:payeeFields.currencies.optional(),
	active:z.boolean().optional(),
}).strict().superRefine((value,context)=>{
	if(value.currencies&&new Set(value.currencies).size!==value.currencies.length)context.addIssue({code:'custom',path:['currencies'],message:'Currencies must be unique.'});
});

export async function GET(){
	try{
		await requireAdmin();
		const payees=await db.walletPayee.findMany({include:{createdBy:{select:{name:true,email:true}}},orderBy:[{active:'desc'},{countryCode:'asc'},{name:'asc'}]});
		return NextResponse.json({payees},{headers:{'Cache-Control':'private, no-store'}});
	}catch(error){
		if(error instanceof Error&&error.message==='UNAUTHORIZED')return NextResponse.json({error:'Unauthorized'},{status:401});
		return NextResponse.json({error:'Forbidden'},{status:403});
	}
}

export async function POST(request:Request){
	try{
		const admin=await requireAdmin();
		const input=createSchema.parse(await request.json());
		const result=await db.$transaction(async tx=>{
			await assertActiveBankAdmin(tx,admin.id);
			const payee=await tx.walletPayee.create({data:{...input,createdById:admin.id}});
			await tx.auditLog.create({data:{actorId:admin.id,action:'WALLET_PAYEE_CREATED',entity:'WALLET_PAYEE',entityId:payee.id,metadata:{
				code:payee.code,type:payee.type,countryCode:payee.countryCode,currencies:payee.currencies,internalOnly:true,
			}}});
			return payee;
		});
		return NextResponse.json({payee:result},{status:201,headers:{'Cache-Control':'private, no-store'}});
	}catch(error){
		if(error instanceof Error&&error.message==='UNAUTHORIZED')return NextResponse.json({error:'Unauthorized'},{status:401});
		if(error instanceof Error&&error.message==='ADMIN_ACCOUNT_REQUIRED')return NextResponse.json({error:'An active administrator account is required.'},{status:403});
		if(error instanceof ZodError)return NextResponse.json({error:'Check the payee name, type, country, code, and supported currencies.'},{status:400});
		if(error&&typeof error==='object'&&'code'in error&&String(error.code)==='P2002')return NextResponse.json({error:'That internal payee code already exists.'},{status:409});
		console.error('Internal wallet payee creation failed.',error instanceof Error?error.name:'UnknownError');
		return NextResponse.json({error:'Unable to create the internal wallet payee.'},{status:503});
	}
}

export async function PATCH(request:Request){
	try{
		const admin=await requireAdmin();
		const input=updateSchema.parse(await request.json());
		const {id,...data}=input;
		const result=await db.$transaction(async tx=>{
			await assertActiveBankAdmin(tx,admin.id);
			const payee=await tx.walletPayee.update({where:{id},data});
			await tx.auditLog.create({data:{actorId:admin.id,action:'WALLET_PAYEE_UPDATED',entity:'WALLET_PAYEE',entityId:payee.id,metadata:{
				code:payee.code,type:payee.type,countryCode:payee.countryCode,currencies:payee.currencies,active:payee.active,internalOnly:true,
			}}});
			return payee;
		});
		return NextResponse.json({payee:result},{headers:{'Cache-Control':'private, no-store'}});
	}catch(error){
		if(error instanceof Error&&error.message==='UNAUTHORIZED')return NextResponse.json({error:'Unauthorized'},{status:401});
		if(error instanceof Error&&error.message==='ADMIN_ACCOUNT_REQUIRED')return NextResponse.json({error:'An active administrator account is required.'},{status:403});
		if(error instanceof ZodError)return NextResponse.json({error:'Check the payee update details.'},{status:400});
		if(error&&typeof error==='object'&&'code'in error&&String(error.code)==='P2025')return NextResponse.json({error:'Internal wallet payee not found.'},{status:404});
		console.error('Internal wallet payee update failed.',error instanceof Error?error.name:'UnknownError');
		return NextResponse.json({error:'Unable to update the internal wallet payee.'},{status:503});
	}
}
