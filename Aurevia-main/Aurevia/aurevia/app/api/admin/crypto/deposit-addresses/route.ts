import {NextResponse} from 'next/server';
import {CryptoDepositAddressStatus,Prisma} from '@prisma/client';
import {z,ZodError} from 'zod';
import {requireAdmin} from '@/lib/auth';
import {db} from '@/lib/db';
import {assertActiveBankAdmin} from '@/lib/platform-bank';
import {normalizeCryptoAsset,normalizeCryptoNetwork,validateCryptoReceivingAddress} from '@/lib/crypto-deposit';

const createSchema=z.object({
	asset:z.string().min(1).max(16),
	network:z.string().min(1).max(32),
	address:z.string().trim().min(20).max(512),
	memo:z.string().trim().max(128).optional(),
	displayName:z.string().trim().min(2).max(120),
	instructions:z.string().trim().min(3).max(1000),
	minimumAmount:z.number().finite().nonnegative().max(100000000).default(0),
	requiredConfirmations:z.number().int().min(1).max(1000).default(1),
	uniqueMemoRequired:z.boolean().default(false),
}).strict();
const patchSchema=z.discriminatedUnion('action',[
	z.object({action:z.literal('UPDATE'),id:z.string().min(1),asset:z.string().optional(),network:z.string().optional(),address:z.string().trim().optional(),memo:z.string().trim().max(128).optional(),displayName:z.string().trim().min(2).max(120).optional(),instructions:z.string().trim().min(3).max(1000).optional(),minimumAmount:z.number().finite().nonnegative().max(100000000).optional(),requiredConfirmations:z.number().int().min(1).max(1000).optional(),uniqueMemoRequired:z.boolean().optional()}).strict(),
	z.object({action:z.literal('SET_STATUS'),id:z.string().min(1),status:z.nativeEnum(CryptoDepositAddressStatus)}).strict(),
	z.object({action:z.literal('DELETE'),id:z.string().min(1)}).strict(),
]);

export async function GET(){
	try{
		await requireAdmin();
		const addresses=await db.cryptoDepositAddress.findMany({orderBy:[{status:'asc'},{createdAt:'desc'}],include:{_count:{select:{deposits:true}}}});
		return NextResponse.json({addresses},{headers:{'Cache-Control':'private, no-store'}});
	}catch(error){
		return NextResponse.json({error:error instanceof Error&&error.message==='UNAUTHORIZED'?'Unauthorized':'Forbidden'},{status:error instanceof Error&&error.message==='UNAUTHORIZED'?401:403});
	}
}

export async function POST(request:Request){
	try{
		const admin=await requireAdmin();
		const input=createSchema.parse(await request.json());
		const asset=normalizeCryptoAsset(input.asset);
		const network=normalizeCryptoNetwork(input.network);
		if(!asset||!network)return NextResponse.json({error:'Choose a supported cryptocurrency and network.'},{status:400});
		const addressError=validateCryptoReceivingAddress(asset,network,input.address);
		if(addressError)return NextResponse.json({error:addressError},{status:400});
		const result=await db.$transaction(async tx=>{
			await assertActiveBankAdmin(tx,admin.id);
			const address=await tx.cryptoDepositAddress.create({data:{
				asset,network,address:input.address,memo:input.memo||null,displayName:input.displayName,
				instructions:input.instructions,minimumAmount:new Prisma.Decimal(input.minimumAmount),
				requiredConfirmations:input.requiredConfirmations,uniqueMemoRequired:input.uniqueMemoRequired,createdById:admin.id,
			}});
			await tx.auditLog.create({data:{actorId:admin.id,action:'CRYPTO_DEPOSIT_ADDRESS_CREATED',entity:'CRYPTO_DEPOSIT_ADDRESS',entityId:address.id,metadata:{asset,network,address:address.address,memoConfigured:Boolean(address.memo),displayName:address.displayName,status:address.status}}});
			return address;
		},{isolationLevel:Prisma.TransactionIsolationLevel.Serializable,maxWait:5_000,timeout:15_000});
		return NextResponse.json({address:result},{status:201});
	}catch(error){
		if(error instanceof ZodError)return NextResponse.json({error:'Invalid crypto deposit address details.'},{status:400});
		if(error instanceof Error&&error.message==='UNAUTHORIZED')return NextResponse.json({error:'Unauthorized'},{status:401});
		if(error instanceof Error&&error.message==='ADMIN_ACCOUNT_REQUIRED')return NextResponse.json({error:'An active administrator account is required.'},{status:403});
		if(error&&typeof error==='object'&&'code'in error&&String(error.code)==='P2002')return NextResponse.json({error:'That asset, network, and address already exist.'},{status:409});
		return NextResponse.json({error:'Unable to create the crypto deposit address.'},{status:400});
	}
}

export async function PATCH(request:Request){
	try{
		const admin=await requireAdmin();
		const input=patchSchema.parse(await request.json());
		const result=await db.$transaction(async tx=>{
			await assertActiveBankAdmin(tx,admin.id);
			if(input.action==='DELETE'){
				const current=await tx.cryptoDepositAddress.findUnique({where:{id:input.id},include:{_count:{select:{deposits:true}}}});
				if(!current)return null;
				if(current._count.deposits>0||current.status==='ACTIVE')throw new Error('CRYPTO_ADDRESS_NOT_SAFE_TO_DELETE');
				await tx.cryptoDepositAddress.delete({where:{id:input.id}});
				await tx.auditLog.create({data:{actorId:admin.id,action:'CRYPTO_DEPOSIT_ADDRESS_DELETED',entity:'CRYPTO_DEPOSIT_ADDRESS',entityId:input.id,metadata:{asset:current.asset,network:current.network,address:current.address}}});
				return {deleted:true};
			}
			const current=await tx.cryptoDepositAddress.findUnique({where:{id:input.id}});
			if(!current)throw new Error('CRYPTO_ADDRESS_NOT_FOUND');
			if(input.action==='SET_STATUS'){
				const changed=await tx.cryptoDepositAddress.update({where:{id:input.id},data:{status:input.status}});
				await tx.auditLog.create({data:{actorId:admin.id,action:'CRYPTO_DEPOSIT_ADDRESS_STATUS_CHANGED',entity:'CRYPTO_DEPOSIT_ADDRESS',entityId:changed.id,metadata:{from:current.status,to:changed.status}}});
				return {address:changed};
			}
			const asset=normalizeCryptoAsset(input.asset||current.asset);
			const network=normalizeCryptoNetwork(input.network||current.network);
			const address=input.address||current.address;
			if(!asset||!network)return null;
			const addressError=validateCryptoReceivingAddress(asset,network,address);
			if(addressError)throw new Error('CRYPTO_ADDRESS_INVALID');
			const changed=await tx.cryptoDepositAddress.update({where:{id:input.id},data:{
				asset,network,address,memo:input.memo!==undefined?(input.memo||null):current.memo,
				displayName:input.displayName??current.displayName,instructions:input.instructions??current.instructions,
				minimumAmount:input.minimumAmount!==undefined?new Prisma.Decimal(input.minimumAmount):current.minimumAmount,
				requiredConfirmations:input.requiredConfirmations??current.requiredConfirmations,
				uniqueMemoRequired:input.uniqueMemoRequired??current.uniqueMemoRequired,
			}});
			await tx.auditLog.create({data:{actorId:admin.id,action:'CRYPTO_DEPOSIT_ADDRESS_UPDATED',entity:'CRYPTO_DEPOSIT_ADDRESS',entityId:changed.id,metadata:{asset,network,addressChanged:address!==current.address,memoConfigured:Boolean(changed.memo)}}});
			return {address:changed};
		},{isolationLevel:Prisma.TransactionIsolationLevel.Serializable,maxWait:5_000,timeout:15_000});
		if(!result)return NextResponse.json({error:'Crypto deposit address not found.'},{status:404});
		return NextResponse.json(result);
	}catch(error){
		if(error instanceof ZodError)return NextResponse.json({error:'Invalid crypto deposit address update.'},{status:400});
		if(error instanceof Error&&error.message==='CRYPTO_ADDRESS_INVALID')return NextResponse.json({error:'The address is invalid for the selected asset and network.'},{status:400});
		if(error instanceof Error&&error.message==='CRYPTO_ADDRESS_NOT_SAFE_TO_DELETE')return NextResponse.json({error:'Deactivate this address instead. Addresses with transaction history or active status cannot be deleted.'},{status:409});
		if(error instanceof Error&&error.message==='CRYPTO_ADDRESS_NOT_FOUND')return NextResponse.json({error:'Crypto deposit address not found.'},{status:404});
		if(error instanceof Error&&error.message==='ADMIN_ACCOUNT_REQUIRED')return NextResponse.json({error:'An active administrator account is required.'},{status:403});
		return NextResponse.json({error:'Unable to update the crypto deposit address.'},{status:400});
	}
}
