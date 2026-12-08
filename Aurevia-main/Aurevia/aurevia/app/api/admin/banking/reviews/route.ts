import {BankingReviewStatus,Prisma} from '@prisma/client';
import {NextResponse} from 'next/server';
import {z,ZodError} from 'zod';
import {requireAdmin} from '@/lib/auth';
import {db} from '@/lib/db';
import {assertActiveBankAdmin} from '@/lib/platform-bank';

const actionSchema=z.object({
	id:z.string().min(1).max(64),
	action:z.enum(['CLEAR','ESCALATE','CLOSE']),
	note:z.string().trim().min(3).max(500),
}).strict();

export async function GET(){
	try{
		await requireAdmin();
		const reviews=await db.bankingReview.findMany({
			where:{status:{in:[BankingReviewStatus.PENDING,BankingReviewStatus.ESCALATED]}},
			include:{user:{select:{id:true,name:true,email:true,aureviaExchangeId:true}},reviewedBy:{select:{id:true,name:true,email:true}}},
			orderBy:{createdAt:'desc'},
			take:200,
		});
		return NextResponse.json({reviews},{headers:{'Cache-Control':'private, no-store'}});
	}catch(error){
		return NextResponse.json({error:error instanceof Error&&error.message==='UNAUTHORIZED'?'Unauthorized':'Forbidden'},{status:error instanceof Error&&error.message==='UNAUTHORIZED'?401:403});
	}
}

export async function PATCH(request:Request){
	try{
		const admin=await requireAdmin();
		const input=actionSchema.parse(await request.json());
		const result=await db.$transaction(async tx=>{
			await assertActiveBankAdmin(tx,admin.id);
			const review=await tx.bankingReview.findUnique({where:{id:input.id}});
			if(!review)throw new Error('BANKING_REVIEW_NOT_FOUND');
			if(review.status===BankingReviewStatus.CLEARED||review.status===BankingReviewStatus.CLOSED)throw new Error('BANKING_REVIEW_FINAL');
			const status=input.action==='CLEAR'?BankingReviewStatus.CLEARED:input.action==='ESCALATE'?BankingReviewStatus.ESCALATED:BankingReviewStatus.CLOSED;
			const changed=await tx.bankingReview.update({where:{id:review.id},data:{status,reviewedById:admin.id,reviewedAt:new Date(),reviewNote:input.note}});
			await tx.auditLog.create({data:{actorId:admin.id,action:'BANKING_TRANSACTION_REVIEW_UPDATED',entity:'BANKING_REVIEW',entityId:changed.id,metadata:{status,note:input.note,reference:changed.reference,amount:changed.amount.toString(),currency:changed.currency}}});
			return changed;
		},{isolationLevel:Prisma.TransactionIsolationLevel.Serializable});
		return NextResponse.json({review:result},{headers:{'Cache-Control':'private, no-store'}});
	}catch(error){
		if(error instanceof ZodError)return NextResponse.json({error:'Choose a review action and provide a note.'},{status:400});
		if(error instanceof Error&&error.message==='UNAUTHORIZED')return NextResponse.json({error:'Unauthorized'},{status:401});
		if(error instanceof Error&&error.message==='ADMIN_ACCOUNT_REQUIRED')return NextResponse.json({error:'An active administrator account is required.'},{status:403});
		if(error instanceof Error&&error.message==='BANKING_REVIEW_NOT_FOUND')return NextResponse.json({error:'Review not found.'},{status:404});
		if(error instanceof Error&&error.message==='BANKING_REVIEW_FINAL')return NextResponse.json({error:'This review is already final.'},{status:409});
		return NextResponse.json({error:'Unable to update the banking review.'},{status:503});
	}
}
