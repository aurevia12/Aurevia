import {BankBeneficiaryStatus,Prisma} from '@prisma/client';
import {NextResponse} from 'next/server';
import {authFailureStatus,requireUser} from '@/lib/auth';
import {db} from '@/lib/db';
import {isAllowedMutationOrigin} from '@/lib/request-security';

export async function DELETE(request:Request,{params}:{params:Promise<{id:string}>}){
	try{
		if(!isAllowedMutationOrigin(request))return NextResponse.json({error:'Cross-origin request rejected.'},{status:403});
		const user=await requireUser();
		const {id}=await params;
		const result=await db.$transaction(async tx=>{
			const beneficiary=await tx.bankBeneficiary.findFirst({where:{id,userId:user.id,status:BankBeneficiaryStatus.ACTIVE}});
			if(!beneficiary)throw new Error('BENEFICIARY_NOT_FOUND');
			const updated=await tx.bankBeneficiary.update({where:{id:beneficiary.id},data:{status:BankBeneficiaryStatus.REMOVED}});
			await tx.auditLog.create({data:{actorId:user.id,action:'BANK_BENEFICIARY_REMOVED',entity:'BANK_BENEFICIARY',entityId:beneficiary.id,metadata:{nickname:beneficiary.nickname,aureviaExchangeId:beneficiary.aureviaExchangeId,internalOnly:true}}});
			return updated;
		},{isolationLevel:Prisma.TransactionIsolationLevel.Serializable});
		return NextResponse.json({beneficiary:result},{headers:{'Cache-Control':'private, no-store'}});
	}catch(error){
		const status=authFailureStatus(error);
		if(status)return NextResponse.json({error:status===401?'Unauthorized':'Forbidden'},{status});
		if(error instanceof Error&&error.message==='BENEFICIARY_NOT_FOUND')return NextResponse.json({error:'Beneficiary not found.'},{status:404});
		return NextResponse.json({error:'Unable to remove the beneficiary.'},{status:503});
	}
}
