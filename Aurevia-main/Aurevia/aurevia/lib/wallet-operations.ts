import {AccountMode,EntryType,NotificationType,Prisma,UserStatus,WalletOperationStatus,WalletOperationType,WalletPayeeType,WalletScheduleFrequency} from '@prisma/client';
import {randomUUID} from 'node:crypto';
import {balance,ensureSystemAccount,ensureUserLedger,initializeDemoAccount} from '@/lib/ledger';
import {availableWalletAmount,getWalletReservations,roundWalletAmount} from '@/lib/real-wallet-reservations';
import {createNotification} from '@/lib/notifications';
import {db} from '@/lib/db';
import {assertBankAccountActive} from '@/lib/platform-bank';

type Tx=Prisma.TransactionClient;
const Decimal=Prisma.Decimal;

const defaultPolicy={
	minimumAmount:new Decimal('0.01'),
	maximumAmount:new Decimal('10000'),
	dailyLimit:new Decimal('25000'),
	fixedFee:new Decimal(0),
	feePercent:new Decimal(0),
	enabled:true,
};

const userOperationTypes=[
	WalletOperationType.TRANSFER,
	WalletOperationType.BILL_PAYMENT,
	WalletOperationType.MERCHANT_CHECKOUT,
	WalletOperationType.SUBSCRIPTION_PAYMENT,
] as const;

export class WalletOperationError extends Error{
	constructor(readonly code:string){super(code);}
}

export function isUserWalletOperationType(value:WalletOperationType){
	return (userOperationTypes as readonly WalletOperationType[]).includes(value);
}

export async function getWalletOperationQuote(tx:Tx,input:{
	accountMode:AccountMode;
	type:WalletOperationType;
	amount:Prisma.Decimal|string|number;
	currency:string;
	feeTerms?:{fixedFee:Prisma.Decimal|string|number;feePercent:Prisma.Decimal|string|number};
}){
	const currency=input.currency.trim().toUpperCase();
	if(!/^[A-Z]{3}$/.test(currency))throw new WalletOperationError('INVALID_CURRENCY');
	const amount=roundWalletAmount(currency,new Decimal(input.amount));
	if(!amount.isFinite()||amount.lte(0))throw new WalletOperationError('INVALID_AMOUNT');
	const policy=await tx.walletPolicy.findUnique({
		where:{accountMode_operationType_currency:{accountMode:input.accountMode,operationType:input.type,currency}},
	});
	const activePolicy=policy??defaultPolicy;
	if(!activePolicy.enabled)throw new WalletOperationError('WALLET_OPERATION_DISABLED');
	if(amount.lt(activePolicy.minimumAmount)||amount.gt(activePolicy.maximumAmount))throw new WalletOperationError('AMOUNT_OUT_OF_RANGE');
	const fixedFee=input.feeTerms?new Decimal(input.feeTerms.fixedFee):activePolicy.fixedFee;
	const feePercent=input.feeTerms?new Decimal(input.feeTerms.feePercent):activePolicy.feePercent;
	if(fixedFee.lt(0)||feePercent.lt(0)||feePercent.gt(100))throw new WalletOperationError('INVALID_FEE_POLICY');
	const feeAmount=roundWalletAmount(currency,fixedFee.plus(amount.mul(feePercent).div(100)));
	return {amount,feeAmount,totalDebit:amount.plus(feeAmount),currency,fixedFee,feePercent,policyUpdatedAt:policy?.updatedAt??null};
}

async function lockAccounts(tx:Tx,accountIds:string[]){
	for(const accountId of [...new Set(accountIds)].sort()){
		await tx.$queryRaw`SELECT "id" FROM "LedgerAccount" WHERE "id" = ${accountId} FOR UPDATE`;
	}
}

async function getSpendableBalance(tx:Tx,userId:string,accountMode:AccountMode,currency:string,accountId:string){
	const current=await balance(tx,accountId,currency);
	const reservations=await getWalletReservations(tx,userId,accountMode,currency);
	return availableWalletAmount(current,reservations);
}

function assertTargetType(type:WalletOperationType,payeeType:WalletPayeeType|undefined,counterpartyUserId:string|undefined){
	if(type===WalletOperationType.TRANSFER){
		if(!counterpartyUserId||payeeType)throw new WalletOperationError('INVALID_TRANSFER_TARGET');
		return;
	}
	if(type===WalletOperationType.BILL_PAYMENT&&payeeType!==WalletPayeeType.BILLER)throw new WalletOperationError('BILLER_NOT_AVAILABLE');
	if((type===WalletOperationType.MERCHANT_CHECKOUT||type===WalletOperationType.SUBSCRIPTION_PAYMENT)&&payeeType!==WalletPayeeType.MERCHANT){
		throw new WalletOperationError('MERCHANT_NOT_AVAILABLE');
	}
	if(type===WalletOperationType.SCHEDULED_PAYMENT&&!counterpartyUserId&&payeeType!==WalletPayeeType.BILLER&&payeeType!==WalletPayeeType.MERCHANT){
		throw new WalletOperationError('INVALID_PAYMENT_TARGET');
	}
	if(counterpartyUserId&&payeeType)throw new WalletOperationError('INVALID_PAYMENT_TARGET');
}

export async function createWalletOperation(tx:Tx,input:{
	userId:string;
	accountMode:AccountMode;
	type:WalletOperationType;
	amount:Prisma.Decimal|string|number;
	currency:string;
	idempotencyKey:string;
	counterpartyUserId?:string;
	payeeId?:string;
	scheduleId?:string;
	expectedFeeAmount?:Prisma.Decimal|string|number;
	feeTerms?:{fixedFee:Prisma.Decimal|string|number;feePercent:Prisma.Decimal|string|number};
}){
	if(!/^[A-Za-z0-9:_-]{12,180}$/.test(input.idempotencyKey))throw new WalletOperationError('INVALID_IDEMPOTENCY_KEY');
	const idempotencyKey=`${input.userId}:${input.idempotencyKey}`;
	if(idempotencyKey.length>180)throw new WalletOperationError('INVALID_IDEMPOTENCY_KEY');
	const currency=input.currency.trim().toUpperCase();
	const amount=roundWalletAmount(currency,new Decimal(input.amount));
	if(!/^[A-Z]{3}$/.test(currency)||!amount.isFinite()||amount.lte(0))throw new WalletOperationError('INVALID_AMOUNT');
	const prior=await tx.walletOperation.findUnique({where:{idempotencyKey}});
	if(prior){
		if(prior.userId!==input.userId||prior.accountMode!==input.accountMode||prior.type!==input.type||
			!prior.amount.equals(amount)||prior.currency!==currency||
			prior.counterpartyUserId!==(input.counterpartyUserId??null)||prior.payeeId!==(input.payeeId??null)||
			prior.scheduleId!==(input.scheduleId??null)){
			throw new WalletOperationError('IDEMPOTENCY_KEY_REUSED');
		}
		return {operation:prior,replayed:true};
	}
	const quote=await getWalletOperationQuote(tx,{...input,amount,currency});
	if(input.expectedFeeAmount!==undefined&&!quote.feeAmount.equals(roundWalletAmount(currency,new Decimal(input.expectedFeeAmount)))){
		throw new WalletOperationError('FEE_POLICY_CHANGED');
	}

	const owner=await tx.user.findUnique({where:{id:input.userId},select:{id:true,role:true,status:true,accountMode:true,accountRestricted:true}});
	if(!owner||owner.role!=='USER'||owner.status!==UserStatus.ACTIVE||owner.accountRestricted)throw new WalletOperationError('WALLET_ACCOUNT_UNAVAILABLE');
	if(owner.accountMode!==input.accountMode)throw new WalletOperationError('ACCOUNT_MODE_CHANGED');
	if(!isUserWalletOperationType(input.type)&&input.type!==WalletOperationType.SCHEDULED_PAYMENT)throw new WalletOperationError('UNSUPPORTED_WALLET_OPERATION');
	if(input.accountMode===AccountMode.REAL)await assertBankAccountActive(tx,owner.id);

	let counterparty:null|{id:string;accountMode:AccountMode;status:UserStatus;accountRestricted:boolean}=null;
	let payee:null|{id:string;code:string;name:string;type:WalletPayeeType;currencies:string[];active:boolean}=null;
	if(input.counterpartyUserId){
		counterparty=await tx.user.findUnique({where:{id:input.counterpartyUserId},select:{id:true,accountMode:true,status:true,accountRestricted:true}});
		if(!counterparty||counterparty.status!==UserStatus.ACTIVE||counterparty.accountRestricted||counterparty.accountMode!==input.accountMode){
			throw new WalletOperationError('RECIPIENT_UNAVAILABLE');
		}
		if(counterparty.id===owner.id)throw new WalletOperationError('SELF_TRANSFER_NOT_ALLOWED');
		if(input.accountMode===AccountMode.REAL)await assertBankAccountActive(tx,counterparty.id);
	}
	if(input.payeeId){
		payee=await tx.walletPayee.findUnique({where:{id:input.payeeId},select:{id:true,code:true,name:true,type:true,currencies:true,active:true}});
		if(!payee?.active||!payee.currencies.includes(quote.currency))throw new WalletOperationError('PAYEE_UNAVAILABLE');
	}
	assertTargetType(input.type,payee?.type,counterparty?.id);

	const policy=await tx.walletPolicy.findUnique({
		where:{accountMode_operationType_currency:{accountMode:input.accountMode,operationType:input.type,currency:quote.currency}},
	});
	const now=new Date();
	const utcDay=new Date(Date.UTC(now.getUTCFullYear(),now.getUTCMonth(),now.getUTCDate()));
	const daily=await tx.walletOperation.aggregate({
		where:{userId:owner.id,accountMode:input.accountMode,type:input.type,currency:quote.currency,status:WalletOperationStatus.COMPLETED,createdAt:{gte:utcDay}},
		_sum:{amount:true},
	});
	if((daily._sum.amount??new Decimal(0)).plus(quote.amount).gt(policy?.dailyLimit??defaultPolicy.dailyLimit)){
		throw new WalletOperationError('DAILY_LIMIT_EXCEEDED');
	}

	if(input.accountMode===AccountMode.DEMO)await initializeDemoAccount(tx,owner.id);
	const source=await ensureUserLedger(tx,owner.id,input.accountMode,quote.currency);
	const receiver=counterparty
		?await ensureUserLedger(tx,counterparty.id,input.accountMode,quote.currency)
		:await ensureSystemAccount(tx,`SYSTEM:WALLET_PAYEE:${payee!.id}:${input.accountMode}:${quote.currency}`,`${input.accountMode} internal payee ${payee!.code}`,quote.currency,input.accountMode);
	const feeAccount=quote.feeAmount.gt(0)
		?await ensureSystemAccount(tx,`SYSTEM:WALLET_FEES:${input.accountMode}:${quote.currency}`,`${input.accountMode} internal wallet fee revenue`,quote.currency,input.accountMode)
		:null;
	await lockAccounts(tx,[source.id,receiver.id,...(feeAccount?[feeAccount.id]:[])]);
	const available=await getSpendableBalance(tx,owner.id,input.accountMode,quote.currency,source.id);
	if(available.lt(quote.totalDebit))throw new WalletOperationError('INSUFFICIENT_AVAILABLE_BALANCE');

	const reference=`WALLET:${randomUUID()}`;
	const description=counterparty
		?'Internal wallet transfer'
		:input.type===WalletOperationType.BILL_PAYMENT
			?`Internal bill payment · ${payee!.name}`
			:input.type===WalletOperationType.SUBSCRIPTION_PAYMENT
				?`Internal subscription payment · ${payee!.name}`
				:input.type===WalletOperationType.MERCHANT_CHECKOUT
					?`Internal merchant checkout · ${payee!.name}`
					:`Internal scheduled payment · ${payee!.name}`;
	const entries:Prisma.LedgerEntryCreateWithoutTransactionInput[]=[
		{account:{connect:{id:source.id}},accountMode:input.accountMode,type:EntryType.DEBIT,amount:quote.totalDebit},
		{account:{connect:{id:receiver.id}},accountMode:input.accountMode,type:EntryType.CREDIT,amount:quote.amount},
	];
	if(feeAccount&&quote.feeAmount.gt(0))entries.push({account:{connect:{id:feeAccount.id}},accountMode:input.accountMode,type:EntryType.CREDIT,amount:quote.feeAmount});
	const ledgerTransaction=await tx.ledgerTransaction.create({
		data:{reference,description,accountMode:input.accountMode,entries:{create:entries}},
	});
	const operation=await tx.walletOperation.create({
		data:{
			userId:owner.id,
			counterpartyUserId:counterparty?.id,
			payeeId:payee?.id,
			accountMode:input.accountMode,
			type:input.type,
			status:WalletOperationStatus.COMPLETED,
			amount:quote.amount,
			feeAmount:quote.feeAmount,
			currency:quote.currency,
			reference,
			idempotencyKey,
			description,
			ledgerTransactionId:ledgerTransaction.id,
			scheduleId:input.scheduleId,
		},
	});
	await tx.auditLog.create({data:{
		actorId:owner.id,
		action:'WALLET_OPERATION_COMPLETED',
		entity:'WALLET_OPERATION',
		entityId:operation.id,
		metadata:{type:operation.type,accountMode:operation.accountMode,currency:operation.currency,amount:operation.amount.toString(),feeAmount:operation.feeAmount.toString(),reference:operation.reference,ledgerTransactionId:ledgerTransaction.id,payeeId:operation.payeeId,counterpartyUserId:operation.counterpartyUserId,internalOnly:true},
	}});
	if(input.accountMode===AccountMode.REAL){
		const reviewThreshold=(policy?.dailyLimit??defaultPolicy.dailyLimit).times('0.5');
		if(quote.amount.gte(reviewThreshold)){
			await tx.bankingReview.create({data:{
				userId:owner.id,
				reference:operation.reference,
				amount:quote.amount,
				currency:quote.currency,
				operationType:operation.type,
				reason:'Large REAL internal payment exceeded 50 percent of the configured daily operation limit.',
				ledgerTransactionId:ledgerTransaction.id,
			}});
			await tx.auditLog.create({data:{
				actorId:owner.id,
				action:'BANKING_TRANSACTION_REVIEW_FLAGGED',
				entity:'BANKING_REVIEW',
				entityId:operation.reference,
				metadata:{operationId:operation.id,reference:operation.reference,amount:operation.amount.toString(),currency:operation.currency,reason:'Large internal transaction threshold',internalOnly:true},
			}});
		}
	}
	if(counterparty){
		await createNotification(tx,{
			userId:counterparty.id,
			type:NotificationType.ACCOUNT,
			title:'Internal wallet transfer received',
			message:`${quote.amount.toString()} ${quote.currency} was credited to your ${input.accountMode} wallet. This is an internal Aurevia ledger transfer.`,
			dedupeKey:`wallet-operation:${operation.id}:received`,
			relatedEntity:'WALLET_OPERATION',
			relatedId:operation.id,
			actionUrl:'/wallet/transactions',
		});
	}
	return {operation,replayed:false};
}

export async function refundWalletOperation(tx:Tx,input:{
	operationId:string;
	adminId:string;
	idempotencyKey:string;
	reason:string;
}){
	const admin=await tx.user.findUnique({where:{id:input.adminId},select:{role:true,status:true}});
	if(!admin||admin.role!=='ADMIN'||admin.status!==UserStatus.ACTIVE)throw new WalletOperationError('ADMIN_ACCOUNT_REQUIRED');
	const reversalKey=`ADMIN:${input.adminId}:${input.idempotencyKey}`;
	const operation=await tx.walletOperation.findUnique({
		where:{id:input.operationId},
		include:{ledgerTransaction:{include:{entries:{include:{account:true}}}},reversedBy:true},
	});
	if(!operation)throw new WalletOperationError('WALLET_OPERATION_NOT_FOUND');
	if(operation.reversedBy){
		if(operation.reversedBy.idempotencyKey===reversalKey)return {operation:operation.reversedBy,replayed:true};
		throw new WalletOperationError('WALLET_OPERATION_ALREADY_REVERSED');
	}
	if(operation.status!==WalletOperationStatus.COMPLETED||!operation.ledgerTransaction)throw new WalletOperationError('WALLET_OPERATION_NOT_REFUNDABLE');
	if(operation.type===WalletOperationType.REFUND||operation.type===WalletOperationType.REVERSAL)throw new WalletOperationError('WALLET_OPERATION_NOT_REFUNDABLE');
	if(!/^[A-Za-z0-9:_-]{12,180}$/.test(input.idempotencyKey)||!input.reason.trim()||input.reason.trim().length>300){
		throw new WalletOperationError('INVALID_REFUND_DETAILS');
	}
	await tx.$queryRaw`SELECT "id" FROM "WalletOperation" WHERE "id" = ${operation.id} FOR UPDATE`;
	const entries=operation.ledgerTransaction.entries;
	await lockAccounts(tx,entries.map(entry=>entry.accountId));
	for(const entry of entries){
		if(entry.type!==EntryType.CREDIT)continue;
		const funds=await balance(tx,entry.accountId,entry.account.currency);
		if(funds.lt(entry.amount))throw new WalletOperationError('REFUND_FUNDS_UNAVAILABLE');
	}
	const reference=`WALLET:REVERSAL:${randomUUID()}`;
	const reversalTransaction=await tx.ledgerTransaction.create({
		data:{
			reference,
			description:`Internal refund · ${input.reason.trim()}`,
			accountMode:operation.accountMode,
			entries:{create:entries.map(entry=>({
				accountId:entry.accountId,
				accountMode:entry.accountMode,
				type:entry.type===EntryType.CREDIT?EntryType.DEBIT:EntryType.CREDIT,
				amount:entry.amount,
			}))},
		},
	});
	const reversal=await tx.walletOperation.create({
		data:{
			userId:operation.userId,
			counterpartyUserId:operation.counterpartyUserId,
			payeeId:operation.payeeId,
			accountMode:operation.accountMode,
			type:WalletOperationType.REFUND,
			status:WalletOperationStatus.COMPLETED,
			amount:operation.amount,
			feeAmount:operation.feeAmount,
			currency:operation.currency,
			reference,
			idempotencyKey:reversalKey,
			description:`Internal refund · ${input.reason.trim()}`,
			ledgerTransactionId:reversalTransaction.id,
			reversalOfId:operation.id,
		},
	});
	await tx.walletOperation.update({where:{id:operation.id},data:{status:WalletOperationStatus.REVERSED}});
	await tx.auditLog.create({data:{
		actorId:input.adminId,
		action:'WALLET_OPERATION_REFUNDED',
		entity:'WALLET_OPERATION',
		entityId:operation.id,
		metadata:{reversalOperationId:reversal.id,reference,reason:input.reason.trim(),amount:operation.amount.toString(),feeAmount:operation.feeAmount.toString(),accountMode:operation.accountMode,ledgerTransactionId:reversalTransaction.id},
	}});
	return {operation:reversal,replayed:false};
}

export function advanceWalletSchedule(date:Date,frequency:WalletScheduleFrequency){
	const next=new Date(date);
	if(frequency===WalletScheduleFrequency.DAILY)next.setUTCDate(next.getUTCDate()+1);
	else if(frequency===WalletScheduleFrequency.WEEKLY)next.setUTCDate(next.getUTCDate()+7);
	else{
		const day=next.getUTCDate();
		next.setUTCDate(1);
		next.setUTCMonth(next.getUTCMonth()+1);
		const lastDay=new Date(Date.UTC(next.getUTCFullYear(),next.getUTCMonth()+1,0)).getUTCDate();
		next.setUTCDate(Math.min(day,lastDay));
	}
	return next;
}

export async function processDueWalletSchedules(limit=50,now=new Date()){
	if(!Number.isInteger(limit)||limit<1||limit>200)throw new WalletOperationError('INVALID_SCHEDULE_BATCH');
	return db.$transaction(async tx=>{
		const rows=await tx.$queryRaw<Array<{id:string}>>`
			SELECT "id" FROM "WalletSchedule"
			WHERE "active" = TRUE AND "nextRunAt" <= ${now}
			ORDER BY "nextRunAt", "id"
			LIMIT ${limit}
			FOR UPDATE SKIP LOCKED
		`;
		if(!rows.length)return {processed:0,completed:0,failed:0};
		const schedules=await tx.walletSchedule.findMany({where:{id:{in:rows.map(row=>row.id)}},orderBy:{nextRunAt:'asc'}});
		let completed=0;
		let failed=0;
		for(const schedule of schedules){
			const scheduledKey=`${schedule.id}:${schedule.nextRunAt.toISOString().replaceAll(':','-').replace('.','-')}`;
			try{
				await createWalletOperation(tx,{
					userId:schedule.userId,
					accountMode:schedule.accountMode,
					type:schedule.type,
					amount:schedule.amount,
					currency:schedule.currency,
					counterpartyUserId:schedule.counterpartyUserId??undefined,
					payeeId:schedule.payeeId??undefined,
					scheduleId:schedule.id,
					idempotencyKey:scheduledKey,
					feeTerms:{fixedFee:schedule.fixedFee,feePercent:schedule.feePercent},
				});
				completed++;
			}catch(error){
				if(!(error instanceof WalletOperationError))throw error;
				const idempotencyKey=`${schedule.userId}:${scheduledKey}`;
				const prior=await tx.walletOperation.findUnique({where:{idempotencyKey},select:{id:true}});
				if(!prior){
					await tx.walletOperation.create({data:{
						userId:schedule.userId,
						counterpartyUserId:schedule.counterpartyUserId,
						payeeId:schedule.payeeId,
						accountMode:schedule.accountMode,
						type:schedule.type,
						status:WalletOperationStatus.FAILED,
						amount:schedule.amount,
						currency:schedule.currency,
						reference:`WALLET:FAILED:${randomUUID()}`,
						idempotencyKey,
						description:`Scheduled internal payment failed: ${error.code}`,
						failureCode:error.code,
						scheduleId:schedule.id,
					}});
					await tx.auditLog.create({data:{actorId:schedule.userId,action:'WALLET_SCHEDULE_FAILED',entity:'WALLET_SCHEDULE',entityId:schedule.id,metadata:{failureCode:error.code,accountMode:schedule.accountMode,amount:schedule.amount.toString(),currency:schedule.currency,scheduledAt:schedule.nextRunAt.toISOString()}}});
				}
				failed++;
			}
			const runCount=schedule.runCount+1;
			const nextRunAt=advanceWalletSchedule(schedule.nextRunAt,schedule.frequency);
			const finished=Boolean((schedule.maximumRuns&&runCount>=schedule.maximumRuns)||(schedule.endsAt&&nextRunAt>schedule.endsAt));
			await tx.walletSchedule.update({where:{id:schedule.id},data:{runCount,lastExecutedAt:now,nextRunAt,active:!finished}});
		}
		return {processed:schedules.length,completed,failed};
	},{isolationLevel:Prisma.TransactionIsolationLevel.Serializable,maxWait:5_000,timeout:30_000});
}
