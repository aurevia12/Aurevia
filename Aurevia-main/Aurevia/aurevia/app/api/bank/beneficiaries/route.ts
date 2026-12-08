import {BankBeneficiaryStatus,Prisma,UserStatus} from '@prisma/client';
import {NextResponse} from 'next/server';
import {z,ZodError} from 'zod';
import {authFailureStatus,requireUser} from '@/lib/auth';
import {db} from '@/lib/db';
import {isAllowedMutationOrigin} from '@/lib/request-security';
import {assertBankAccountActive} from '@/lib/platform-bank';

const createSchema=z.object({
	aureviaExchangeId:z.string().trim().min(4).max(40),
	nickname:z.string().trim().min(2).max(80),
}).strict();

export async function GET(){
	try{
		const user=await requireUser();
		const beneficiaries=await db.bankBeneficiary.findMany({
			where:{userId:user.id,status:BankBeneficiaryStatus.ACTIVE},
			orderBy:{nickname:'asc'},
		});
		return NextResponse.json({beneficiaries},{headers:{'Cache-Control':'private, no-store'}});
	}catch(error){
		const status=authFailureStatus(error);
		if(status)return NextResponse.json({error:status===401?'Unauthorized':'Forbidden'},{status});
		return NextResponse.json({error:'Beneficiaries are temporarily unavailable.'},{status:503});
	}
}

export async function POST(request:Request){
	try{
		if(!isAllowedMutationOrigin(request))return NextResponse.json({error:'Cross-origin request rejected.'},{status:403});
		const user=await requireUser();
		const input=createSchema.parse(await request.json());
		const result=await db.$transaction(async tx=>{
			const owner=await tx.user.findUnique({where:{id:user.id},select:{accountMode:true,status:true,accountRestricted:true,aureviaExchangeId:true}});
			if(!owner||owner.status!==UserStatus.ACTIVE||owner.accountRestricted)throw new Error('BANK_ACCOUNT_UNAVAILABLE');
			if(owner.accountMode!=='REAL')throw new Error('REAL_MODE_REQUIRED');
			await assertBankAccountActive(tx,user.id);
			if(input.aureviaExchangeId===owner.aureviaExchangeId)throw new Error('SELF_BENEFICIARY');
			const recipient=await tx.user.findUnique({where:{aureviaExchangeId:input.aureviaExchangeId},select:{id:true,status:true,accountMode:true,accountRestricted:true}});
			if(!recipient||recipient.status!==UserStatus.ACTIVE||recipient.accountRestricted||recipient.accountMode!=='REAL')throw new Error('RECIPIENT_UNAVAILABLE');
			const beneficiary=await tx.bankBeneficiary.upsert({
				where:{userId_aureviaExchangeId:{userId:user.id,aureviaExchangeId:input.aureviaExchangeId}},
				update:{nickname:input.nickname,status:BankBeneficiaryStatus.ACTIVE},
				create:{userId:user.id,aureviaExchangeId:input.aureviaExchangeId,nickname:input.nickname,status:BankBeneficiaryStatus.ACTIVE},
			});
			await tx.auditLog.create({data:{actorId:user.id,action:'BANK_BENEFICIARY_ADDED',entity:'BANK_BENEFICIARY',entityId:beneficiary.id,metadata:{nickname:beneficiary.nickname,aureviaExchangeId:beneficiary.aureviaExchangeId,internalOnly:true}}});
			return beneficiary;
		},{isolationLevel:Prisma.TransactionIsolationLevel.Serializable});
		return NextResponse.json({beneficiary:result},{status:201,headers:{'Cache-Control':'private, no-store'}});
	}catch(error){
		const status=authFailureStatus(error);
		if(status)return NextResponse.json({error:status===401?'Unauthorized':'Forbidden'},{status});
		if(error instanceof ZodError)return NextResponse.json({error:'Enter a valid Aurevia recipient ID and nickname.'},{status:400});
		if(error instanceof Error&&error.message==='REAL_MODE_REQUIRED')return NextResponse.json({error:'Beneficiaries are available in REAL mode only.'},{status:403});
		if(error instanceof Error&&error.message==='SELF_BENEFICIARY')return NextResponse.json({error:'You cannot add your own account as a beneficiary.'},{status:400});
		if(error instanceof Error&&error.message==='RECIPIENT_UNAVAILABLE')return NextResponse.json({error:'The Aurevia recipient is unavailable.'},{status:404});
		if(error instanceof Error&&error.message==='BANK_ACCOUNT_UNAVAILABLE')return NextResponse.json({error:'Bank account is unavailable.'},{status:403});
		return NextResponse.json({error:'Unable to save the beneficiary.'},{status:503});
	}
}
