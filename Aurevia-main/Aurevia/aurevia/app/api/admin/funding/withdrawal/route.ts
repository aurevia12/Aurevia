import {NextResponse} from 'next/server';
import {AccountMode,BankAccountStatus,FundingStatus,FundingType,NotificationType,Prisma} from '@prisma/client';
import {z,ZodError} from 'zod';
import {requireFinancialReviewer} from '@/lib/auth';
import {db} from '@/lib/db';
import {balance,ensureSystemAccount,ensureUserLedger,postWithdrawalDebitWithFee,postWithdrawalRefund} from '@/lib/ledger';
import {createNotification} from '@/lib/notifications';
import {rateLimit} from '@/lib/rate-limit';
import {jsonSafe} from '@/lib/serializers';
import {getRealWithdrawableBalance} from '@/lib/real-withdrawals';
import {MAX_REAL_WITHDRAWAL_USD,MIN_REAL_WITHDRAWAL_USD,REQUIRED_REAL_WITHDRAWAL_RESERVE_USD} from '@/lib/withdrawal-fee';
import {assertActiveBankReviewer} from '@/lib/platform-bank';
import {lockRealWalletCurrencies} from '@/lib/real-wallet-reservations';
import {cancelWithdrawalApprovalSms,enqueueWithdrawalApprovalSms} from '@/lib/withdrawal-approval-sms-outbox';

const schema=z.object({
	id:z.string().min(1).max(64),
	action:z.enum(['APPROVE','REJECT','REQUEST_INFO','PROCESS','COMPLETE','FAIL']),
	note:z.string().trim().max(500).optional(),
	confirmInternalPosting:z.literal(true).optional(),
}).superRefine((value,context)=>{
	if(['REJECT','REQUEST_INFO','FAIL'].includes(value.action)&&!value.note)context.addIssue({code:'custom',path:['note'],message:'An audit note is required.'});
	if(value.action==='COMPLETE'&&value.confirmInternalPosting!==true){
		context.addIssue({code:'custom',path:['confirmInternalPosting'],message:'Confirm that this internal Aurevia ledger withdrawal should be posted.'});
	}
});

const pendingStatuses:FundingStatus[]=[FundingStatus.PENDING,FundingStatus.PENDING_REVIEW];

export async function POST(request:Request){
	try{
		const admin=await requireFinancialReviewer();
		rateLimit(`admin-withdrawal:${admin.id}`,30,60_000);
		const input=schema.parse(await request.json());
		const idempotencyKey=request.headers.get('Idempotency-Key')||'';
		if(!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(idempotencyKey))return NextResponse.json({error:'A valid idempotency key is required.'},{status:400});
		const result=await db.$transaction(async tx=>{
			await assertActiveBankReviewer(tx,admin.id);
			const replay=await tx.auditLog.findFirst({where:{entity:'FUNDING',entityId:input.id,metadata:{path:['idempotencyKey'],equals:idempotencyKey}},select:{id:true,action:true}});
			if(replay){
				const initiatedAction=`WITHDRAWAL_${input.action}_INITIATED`;
				if(replay.action!==`WITHDRAWAL_${input.action}`&&replay.action!==initiatedAction)throw new Error('IDEMPOTENCY_KEY_REUSED');
				return {request:await tx.fundingRequest.findUniqueOrThrow({where:{id:input.id}}),replayed:true,approvalRequired:replay.action===initiatedAction};
			}
			const current=await tx.fundingRequest.findUnique({where:{id:input.id}});
			if(!current||current.type!==FundingType.WITHDRAWAL)throw new Error('WITHDRAWAL_NOT_FOUND');
			if(current.accountMode!==AccountMode.REAL)throw new Error('DEMO_WITHDRAWAL_DISABLED');
			if(admin.id===current.userId)throw new Error('WITHDRAWAL_SELF_REVIEW_FORBIDDEN');
			if(['PROCESS','FAIL'].includes(input.action)&&admin.role!=='ADMIN')throw new Error('ADMIN_WITHDRAWAL_ACTION_REQUIRED');
			const user=await tx.user.findUnique({where:{id:current.userId},select:{withdrawalEnabled:true,accountRestricted:true,status:true,bankAccount:{select:{status:true}}}});
			if(!user||user.status!=='ACTIVE'||!user.withdrawalEnabled||user.accountRestricted)throw new Error('WITHDRAWAL_RESTRICTED');
			if(['APPROVE','PROCESS','COMPLETE'].includes(input.action)&&user.bankAccount&&(user.bankAccount.status===BankAccountStatus.FROZEN||user.bankAccount.status===BankAccountStatus.CLOSED))throw new Error('WITHDRAWAL_RESTRICTED');

			const stamp=new Date();
			let update:Prisma.FundingRequestUncheckedUpdateManyInput;
			let nextStatus:FundingStatus;
			let approvalRequired=false;
			switch(input.action){
				case 'APPROVE':
					if(!pendingStatuses.includes(current.status))throw new Error('WITHDRAWAL_INVALID_TRANSITION');
					await lockRealWalletCurrencies(tx,current.userId,[current.currency]);
					const account=await ensureUserLedger(tx,current.userId,AccountMode.REAL,current.currency);
					const ledgerBalance=await balance(tx,account.id);
					const available=await getRealWithdrawableBalance(tx,current.userId,ledgerBalance,current.id);
					if(available.lt(current.amount.plus(REQUIRED_REAL_WITHDRAWAL_RESERVE_USD)))throw new Error('INSUFFICIENT_WITHDRAWABLE_FUNDS');
					if(!current.approvalInitiatedById){
						if(admin.role!=='ADMIN')throw new Error('WITHDRAWAL_ADMIN_INITIATION_REQUIRED');
						approvalRequired=true;
						update={approvalInitiatedById:admin.id,adminNote:input.note||null};
						nextStatus=current.status;
					}else{
						if(admin.role!=='REVIEWER'||current.approvalInitiatedById===admin.id)throw new Error('WITHDRAWAL_INDEPENDENT_REVIEW_REQUIRED');
						update={status:FundingStatus.APPROVED,reviewedAt:stamp,adminNote:input.note||current.adminNote};
						nextStatus=FundingStatus.APPROVED;
					}
					break;
				case 'REJECT':
					if(!pendingStatuses.includes(current.status)&&current.status!==FundingStatus.APPROVED)throw new Error('WITHDRAWAL_INVALID_TRANSITION');
					update={status:FundingStatus.REJECTED,reviewedAt:stamp,adminNote:input.note};
					nextStatus=FundingStatus.REJECTED;
					break;
				case 'REQUEST_INFO':
					if(!pendingStatuses.includes(current.status))throw new Error('WITHDRAWAL_INVALID_TRANSITION');
					update={status:FundingStatus.PENDING,reviewedAt:stamp,adminNote:input.note,approvalInitiatedById:null};
					nextStatus=FundingStatus.PENDING;
					break;
				case 'PROCESS':
					if(current.status!==FundingStatus.APPROVED)throw new Error('WITHDRAWAL_INVALID_TRANSITION');
					update={status:FundingStatus.PROCESSING,adminNote:input.note||current.adminNote};
					nextStatus=FundingStatus.PROCESSING;
					break;
				case 'FAIL':
					if(current.status!==FundingStatus.APPROVED&&current.status!==FundingStatus.PROCESSING)throw new Error('WITHDRAWAL_INVALID_TRANSITION');
					const debitReference=`FUNDING:${current.id}:APPROVED_WITHDRAWAL_DEBIT`;
					const debit=tx.ledgerTransaction?await tx.ledgerTransaction.findUnique({where:{reference:debitReference},select:{id:true}}):null;
					if(debit){
						await lockRealWalletCurrencies(tx,current.userId,[current.currency]);
						const account=await ensureUserLedger(tx,current.userId,AccountMode.REAL,current.currency);
						const fee=current.feeAmount??new Prisma.Decimal(0);
						const netPayout=current.creditedAmount??current.amount.minus(fee);
						const payoutAccount=await ensureSystemAccount(tx,`SYSTEM:MANUAL_WITHDRAWAL:REAL:${current.currency}`,`Administrator-approved withdrawal clearing`,current.currency,AccountMode.REAL);
						const feeAccount=fee.gt(0)?await ensureSystemAccount(tx,`SYSTEM:MANUAL_WITHDRAWAL_FEE:REAL:${current.currency}`,`REAL withdrawal commission revenue`,current.currency,AccountMode.REAL):payoutAccount;
						await postWithdrawalRefund(tx,{reference:`FUNDING:${current.id}:WITHDRAWAL_REFUND`,description:'Controlled refund of failed or cancelled REAL withdrawal',userAccountId:account.id,payoutAccountId:payoutAccount.id,feeAccountId:feeAccount.id,grossAmount:current.amount,netPayout,feeAmount:fee});
					}
					update={status:FundingStatus.FAILED,adminNote:input.note,settlementReference:debit?`FUNDING:${current.id}:WITHDRAWAL_REFUND`:current.settlementReference};
					nextStatus=FundingStatus.FAILED;
					break;
				case 'COMPLETE': {
					if(current.status!==FundingStatus.PROCESSING)throw new Error('WITHDRAWAL_INVALID_TRANSITION');
					if(current.amount.lt(MIN_REAL_WITHDRAWAL_USD))throw new Error('WITHDRAWAL_BELOW_MINIMUM');
					if(current.amount.gt(MAX_REAL_WITHDRAWAL_USD))throw new Error('WITHDRAWAL_ABOVE_MAXIMUM');
					if(!current.completionInitiatedById||!current.completionProcessingReference?.startsWith('INTERNAL_LEDGER:')){
						if(admin.role!=='ADMIN')throw new Error('WITHDRAWAL_ADMIN_INITIATION_REQUIRED');
						approvalRequired=true;
						update={
							completionInitiatedById:admin.id,
							completionProcessingReference:`INTERNAL_LEDGER:${idempotencyKey}`,
							adminNote:input.note||current.adminNote,
						};
						nextStatus=current.status;
						break;
					}
					if(admin.role!=='REVIEWER'||current.completionInitiatedById===admin.id)throw new Error('WITHDRAWAL_INDEPENDENT_REVIEW_REQUIRED');
					await lockRealWalletCurrencies(tx,current.userId,[current.currency]);
					const account=await ensureUserLedger(tx,current.userId,AccountMode.REAL,current.currency);
					const ledgerBalance=await balance(tx,account.id);
					const available=await getRealWithdrawableBalance(tx,current.userId,ledgerBalance,current.id);
					if(available.lt(current.amount.plus(REQUIRED_REAL_WITHDRAWAL_RESERVE_USD)))throw new Error('INSUFFICIENT_WITHDRAWABLE_FUNDS');
					const fee=current.feeAmount??new Prisma.Decimal(0);
					const netPayout=current.creditedAmount??current.amount.minus(fee);
					if(fee.lt(0)||netPayout.lt(0)||!netPayout.plus(fee).equals(current.amount))throw new Error('INVALID_WITHDRAWAL_ALLOCATION');
					const payoutAccount=await ensureSystemAccount(tx,`SYSTEM:MANUAL_WITHDRAWAL:REAL:${current.currency}`,`Administrator-confirmed withdrawal clearing`,current.currency,AccountMode.REAL);
					const feeAccount=fee.gt(0)?await ensureSystemAccount(tx,`SYSTEM:MANUAL_WITHDRAWAL_FEE:REAL:${current.currency}`,`REAL withdrawal commission revenue`,current.currency,AccountMode.REAL):payoutAccount;
					await postWithdrawalDebitWithFee(tx,{reference:`FUNDING:${current.id}:INTERNAL_WITHDRAWAL`,description:'Administrator-confirmed internal REAL wallet withdrawal and fee; no external payout',userAccountId:account.id,payoutAccountId:payoutAccount.id,feeAccountId:feeAccount.id,grossAmount:current.amount,netPayout,feeAmount:fee});
					update={status:FundingStatus.COMPLETED,processingReference:null,processingConfirmedAt:stamp,settlementReference:`FUNDING:${current.id}:INTERNAL_WITHDRAWAL`,settledAt:stamp,adminNote:input.note||current.adminNote};
					nextStatus=FundingStatus.COMPLETED;
					break;
				}
			}

			const changed=await tx.fundingRequest.updateMany({where:{id:current.id,status:current.status,approvalInitiatedById:current.approvalInitiatedById,completionInitiatedById:current.completionInitiatedById,completionProcessingReference:current.completionProcessingReference},data:update});
			if(changed.count!==1)throw new Error('WITHDRAWAL_INVALID_TRANSITION');
			const updated=await tx.fundingRequest.findUniqueOrThrow({where:{id:current.id}});
			await tx.auditLog.create({data:{actorId:admin.id,action:`WITHDRAWAL_${input.action}${approvalRequired?'_INITIATED':''}`,entity:'FUNDING',entityId:current.id,metadata:{
				idempotencyKey,accountMode:current.accountMode,oldStatus:current.status,newStatus:nextStatus,
				note:input.note||null,internalPostingConfirmed:input.action==='COMPLETE'&&!approvalRequired,
				internalLedgerOnly:true,
				approvalInitiatedById:input.action==='APPROVE'&&approvalRequired?admin.id:current.approvalInitiatedById,
				approvedById:input.action==='APPROVE'&&!approvalRequired?admin.id:null,
				completionInitiatedById:input.action==='COMPLETE'&&approvalRequired?admin.id:current.completionInitiatedById,
				completionConfirmedById:input.action==='COMPLETE'&&!approvalRequired?admin.id:null,
				ledgerDebitReference:input.action==='COMPLETE'&&!approvalRequired?`FUNDING:${current.id}:INTERNAL_WITHDRAWAL`:null,
				grossAmount:input.action==='COMPLETE'?current.amount.toString():null,
				feeAmount:input.action==='COMPLETE'?(current.feeAmount?.toString()??'0'):null,
				feePercent:input.action==='COMPLETE'?(current.feePercent?.toString()??null):null,
				netLedgerDebit:input.action==='COMPLETE'?(current.creditedAmount?.toString()??current.amount.toString()):null,
			}}});
			if(approvalRequired)return {request:updated,replayed:false,approvalRequired:true};
			if(input.action==='APPROVE'){
				await enqueueWithdrawalApprovalSms(tx,{
					userId:updated.userId,
					fundingRequestId:updated.id,
					reference:updated.id,
					amount:updated.amount,
					feeAmount:updated.feeAmount,
					netAmount:updated.creditedAmount,
					currency:updated.currency,
					netCurrency:updated.creditedCurrency,
				});
			}else if(input.action==='REJECT'||input.action==='FAIL'){
				await cancelWithdrawalApprovalSms(tx,updated.id);
			}
			const notificationMessage:Record<typeof input.action,string>={
				APPROVE:`Your withdrawal was approved for internal ledger settlement. The gross amount and disclosed commission will be debited only after the final administrator confirmation. No external payout occurs.`,
				REJECT:'Your withdrawal request was rejected. The reservation has been released and no ledger debit was posted. Review the request record for details.',
				REQUEST_INFO:'An administrator needs more information about your internal wallet withdrawal request. No ledger debit was posted. Review the request record for details.',
				PROCESS:'Your internal wallet withdrawal request is being processed by an administrator. This status does not mean funds left Aurevia.',
				COMPLETE:`An administrator posted an internal wallet withdrawal of ${(current.creditedAmount??current.amount).toFixed(2)} ${current.currency}. This moved ledger balances only; no bank, payment provider, crypto network, or external payout was used.`,
				FAIL:'Your internal withdrawal request failed or was cancelled. Its reservation was released; no external payment was made. Review the transaction history for details.',
			};
			await createNotification(tx,{userId:current.userId,type:NotificationType.WITHDRAWAL,title:`Withdrawal ${nextStatus.toLowerCase().replaceAll('_',' ')}`,message:notificationMessage[input.action],dedupeKey:`withdrawal:${current.id}:${idempotencyKey}`,relatedEntity:'FUNDING',relatedId:current.id,actionUrl:`/wallet/transactions/${current.id}`});
			return {request:updated,replayed:false,approvalRequired:false};
		},{isolationLevel:Prisma.TransactionIsolationLevel.Serializable,maxWait:5_000,timeout:20_000});
		if(result.approvalRequired){
			const {receiptKey,...safeRequest}=result.request;
			return NextResponse.json({...jsonSafe(safeRequest),hasReceipt:!!receiptKey,replayed:result.replayed,approvalRequired:true,message:input.action==='APPROVE'?'Approval initiated. Confirm again to approve this internal REAL withdrawal.':'Internal ledger posting initiated. Confirm again to post the withdrawal; no external payout occurs.'},{status:202,headers:{'Cache-Control':'private, no-store'}});
		}
		const {receiptKey,...safeRequest}=result.request;
		return NextResponse.json({...jsonSafe(safeRequest),hasReceipt:!!receiptKey,replayed:result.replayed},{headers:{'Cache-Control':'private, no-store'}});
	}catch(error){
		if(error instanceof ZodError)return NextResponse.json({error:'Enter a valid withdrawal action. Completion requires explicit confirmation of the internal ledger posting.'},{status:400});
		if(error instanceof Error&&error.message==='UNAUTHORIZED')return NextResponse.json({error:'Unauthorized'},{status:401});
		if(error instanceof Error&&error.message==='FORBIDDEN')return NextResponse.json({error:'Forbidden'},{status:403});
		const known=['ADMIN_ACCOUNT_REQUIRED','WITHDRAWAL_NOT_FOUND','DEMO_WITHDRAWAL_DISABLED','WITHDRAWAL_SELF_REVIEW_FORBIDDEN','WITHDRAWAL_RESTRICTED','WITHDRAWAL_INVALID_TRANSITION','IDEMPOTENCY_KEY_REUSED','INSUFFICIENT_WITHDRAWABLE_FUNDS','WITHDRAWAL_BELOW_MINIMUM','WITHDRAWAL_ABOVE_MAXIMUM','WITHDRAWAL_ADMIN_INITIATION_REQUIRED','WITHDRAWAL_INDEPENDENT_REVIEW_REQUIRED','ADMIN_WITHDRAWAL_ACTION_REQUIRED'];
		if(error instanceof Error&&known.includes(error.message)){
			const status=error.message==='ADMIN_ACCOUNT_REQUIRED'||error.message==='WITHDRAWAL_SELF_REVIEW_FORBIDDEN'||error.message==='WITHDRAWAL_ADMIN_INITIATION_REQUIRED'||error.message==='WITHDRAWAL_INDEPENDENT_REVIEW_REQUIRED'||error.message==='ADMIN_WITHDRAWAL_ACTION_REQUIRED'?403:error.message==='WITHDRAWAL_NOT_FOUND'?404:409;
			const message=error.message==='ADMIN_ACCOUNT_REQUIRED'?'An active administrator or financial reviewer account is required.':error.message==='WITHDRAWAL_ADMIN_INITIATION_REQUIRED'?'Only the primary ADMIN can initiate this withdrawal action.':error.message==='WITHDRAWAL_INDEPENDENT_REVIEW_REQUIRED'?'A different active financial reviewer must confirm this staged withdrawal action.':error.message==='ADMIN_WITHDRAWAL_ACTION_REQUIRED'?'Only the primary ADMIN can perform this withdrawal lifecycle action.':error.message==='INSUFFICIENT_WITHDRAWABLE_FUNDS'?`Approval cannot proceed while keeping at least $${REQUIRED_REAL_WITHDRAWAL_RESERVE_USD.toLocaleString('en-US')} available after reservations.`:error.message==='WITHDRAWAL_BELOW_MINIMUM'?`Completion is not available because the request is below the $${MIN_REAL_WITHDRAWAL_USD.toLocaleString('en-US')} minimum.`:error.message==='WITHDRAWAL_ABOVE_MAXIMUM'?`Completion is not available because the request exceeds the $${MAX_REAL_WITHDRAWAL_USD.toLocaleString('en-US')} maximum.`:error.message.replaceAll('_',' ').toLowerCase();
			return NextResponse.json({error:message},{status});
		}
		if(error&&typeof error==='object'&&'code'in error&&String(error.code)==='P2034')return NextResponse.json({error:'The request changed during processing. Retry with the same idempotency key.'},{status:409});
		console.error('Withdrawal lifecycle update failed.',error instanceof Error?error.name:'UnknownError');
		return NextResponse.json({error:'Unable to update the withdrawal request.'},{status:503});
	}
}
