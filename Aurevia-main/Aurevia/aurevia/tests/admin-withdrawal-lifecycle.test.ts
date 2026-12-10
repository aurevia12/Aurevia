import {AccountMode,FundingStatus,FundingType,Prisma} from '@prisma/client';
import {beforeEach,describe,expect,it,vi} from 'vitest';

const mocks=vi.hoisted(()=>({
	requireFinancialReviewer:vi.fn(),transaction:vi.fn(),ensureUserLedger:vi.fn(),ensureSystemAccount:vi.fn(),
	postDoubleEntry:vi.fn(),postWithdrawalDebitWithFee:vi.fn(),postWithdrawalRefund:vi.fn(),balance:vi.fn(),createNotification:vi.fn(),rateLimit:vi.fn(),
	getRealWithdrawableBalance:vi.fn(),
	enqueueWithdrawalApprovalSms:vi.fn(),cancelWithdrawalApprovalSms:vi.fn(),
}));

vi.mock('@/lib/auth',()=>({requireFinancialReviewer:mocks.requireFinancialReviewer}));
vi.mock('@/lib/db',()=>({db:{$transaction:mocks.transaction}}));
vi.mock('@/lib/ledger',()=>({ensureUserLedger:mocks.ensureUserLedger,ensureSystemAccount:mocks.ensureSystemAccount,postDoubleEntry:mocks.postDoubleEntry,postWithdrawalDebitWithFee:mocks.postWithdrawalDebitWithFee,postWithdrawalRefund:mocks.postWithdrawalRefund,balance:mocks.balance}));
vi.mock('@/lib/notifications',()=>({createNotification:mocks.createNotification}));
vi.mock('@/lib/rate-limit',()=>({rateLimit:mocks.rateLimit}));
vi.mock('@/lib/serializers',()=>({jsonSafe:(value:unknown)=>value}));
vi.mock('@/lib/real-withdrawals',()=>({getRealWithdrawableBalance:mocks.getRealWithdrawableBalance}));
vi.mock('@/lib/platform-bank',()=>({
	assertActiveBankAdmin:vi.fn().mockResolvedValue(undefined),
	assertActiveBankReviewer:vi.fn().mockResolvedValue(undefined),
}));
vi.mock('@/lib/withdrawal-approval-sms-outbox',()=>({
	enqueueWithdrawalApprovalSms:mocks.enqueueWithdrawalApprovalSms,
	cancelWithdrawalApprovalSms:mocks.cancelWithdrawalApprovalSms,
}));

import {POST} from '@/app/api/admin/funding/withdrawal/route';

const withdrawalId='withdrawal-1';
let current:Record<string,unknown>;
type MockModel=Record<string,ReturnType<typeof vi.fn>>;
type TransactionMock={
	$queryRaw:ReturnType<typeof vi.fn>;
	auditLog:MockModel;
	fundingRequest:MockModel;
	user:MockModel;
	ledgerTransaction:MockModel;
};
let tx:TransactionMock;
const newKey=()=>crypto.randomUUID();

function request(action:string,extra:Record<string,unknown>={},key=newKey()){
	return new Request('https://aurevia.test/api/admin/funding/withdrawal',{method:'POST',headers:{'content-type':'application/json','Idempotency-Key':key},body:JSON.stringify({id:withdrawalId,action,...extra})});
}

async function initiateApproval(){
	mocks.requireFinancialReviewer.mockResolvedValue({id:'admin-1',role:'ADMIN'});
	const response=await POST(request('APPROVE'));
	expect(response.status).toBe(202);
	expect(await response.json()).toMatchObject({status:FundingStatus.PENDING_REVIEW,approvalRequired:true});
	expect(current.approvalInitiatedById).toBe('admin-1');
	expect(mocks.enqueueWithdrawalApprovalSms).not.toHaveBeenCalled();
	return response;
}

async function confirmApproval(){
	mocks.requireFinancialReviewer.mockResolvedValue({id:'reviewer-1',role:'REVIEWER'});
	return POST(request('APPROVE'));
}

async function startInternalPosting(){
	mocks.requireFinancialReviewer.mockResolvedValue({id:'admin-1',role:'ADMIN'});
	return POST(request('COMPLETE',{confirmInternalPosting:true}));
}

async function confirmInternalPosting(){
	mocks.requireFinancialReviewer.mockResolvedValue({id:'reviewer-1',role:'REVIEWER'});
	return POST(request('COMPLETE',{confirmInternalPosting:true}));
}

beforeEach(()=>{
	vi.clearAllMocks();
	current={
		id:withdrawalId,userId:'user-1',type:FundingType.WITHDRAWAL,accountMode:AccountMode.REAL,
		status:FundingStatus.PENDING_REVIEW,currency:'USD',amount:new Prisma.Decimal('30000.00'),
		feeAmount:new Prisma.Decimal('3000.00'),feePercent:new Prisma.Decimal('10'),
		creditedAmount:new Prisma.Decimal('27000.00'),creditedCurrency:'USD',
		withdrawalDestinationId:null,adminNote:null,approvalInitiatedById:null,completionInitiatedById:null,completionProcessingReference:null,
	};
	const auditedActions=new Map<string,string>();
	tx={
		$queryRaw:vi.fn().mockResolvedValue([]),
		auditLog:{
			findFirst:vi.fn(async({where}:{where:{metadata:{path:string[];equals:string}}})=>{
				const action=auditedActions.get(where.metadata.equals);
				return action?{id:'audit-1',action}:null;
			}),
			create:vi.fn(async({data}:{data:{action:string;metadata:{idempotencyKey:string}}})=>{
				auditedActions.set(data.metadata.idempotencyKey,data.action);
				return {};
			}),
		},
		fundingRequest:{
			findUnique:vi.fn(async()=>({...current})),
			findUniqueOrThrow:vi.fn(async()=>({...current})),
			updateMany:vi.fn(async({where,data}:{where:{status:string;approvalInitiatedById?:string|null;completionInitiatedById?:string|null;completionProcessingReference?:string|null};data:Record<string,unknown>})=>{
				if(current.status!==where.status)return {count:0};
				for(const field of ['approvalInitiatedById','completionInitiatedById','completionProcessingReference'] as const){
					if(field in where&&current[field]!==where[field])return {count:0};
				}
				current={...current,...data};return {count:1};
			}),
			aggregate:vi.fn().mockResolvedValue({_sum:{amount:new Prisma.Decimal(0)}}),
		},
		ledgerTransaction:{findUnique:vi.fn().mockResolvedValue(null)},
		user:{findUnique:vi.fn(async({where}:{where:{id:string}})=>where.id.startsWith('admin-')?{role:'ADMIN',status:'ACTIVE'}:where.id.startsWith('reviewer-')?{role:'REVIEWER',status:'ACTIVE'}:{withdrawalEnabled:true,accountRestricted:false,status:'ACTIVE'})},
	};
	mocks.requireFinancialReviewer.mockResolvedValue({id:'admin-1',role:'ADMIN'});
	mocks.transaction.mockImplementation(async(callback:(value:unknown)=>Promise<unknown>)=>callback(tx));
	mocks.ensureUserLedger.mockResolvedValue({id:'user-ledger',currency:'USD'});
	mocks.ensureSystemAccount.mockImplementation(async(_tx:unknown,code:string)=>({id:code.includes('FEE')?'withdrawal-fee':'withdrawal-clearing',currency:'USD'}));
	mocks.postDoubleEntry.mockResolvedValue(undefined);
	mocks.postWithdrawalDebitWithFee.mockResolvedValue(undefined);
	mocks.postWithdrawalRefund.mockResolvedValue(undefined);
	mocks.balance.mockResolvedValue(new Prisma.Decimal('100000.00'));
	mocks.createNotification.mockResolvedValue(undefined);
	mocks.getRealWithdrawableBalance.mockResolvedValue(new Prisma.Decimal('100000.00'));
	mocks.enqueueWithdrawalApprovalSms.mockResolvedValue(undefined);
	mocks.cancelWithdrawalApprovalSms.mockResolvedValue(undefined);
});

describe('administrator withdrawal lifecycle',()=>{
	it('posts an internal withdrawal through staged confirmations',async()=>{
		await initiateApproval();
		expect(current.status).toBe(FundingStatus.PENDING_REVIEW);
		const approval=await confirmApproval();
		expect(approval.status).toBe(200);
		expect(current.status).toBe(FundingStatus.APPROVED);
		expect(current.approvalInitiatedById).toBe('admin-1');
		expect(mocks.enqueueWithdrawalApprovalSms).toHaveBeenCalledOnce();
		expect(mocks.postWithdrawalDebitWithFee).not.toHaveBeenCalled();
		expect(mocks.postDoubleEntry).not.toHaveBeenCalled();
		mocks.requireFinancialReviewer.mockResolvedValue({id:'admin-1',role:'ADMIN'});
		const processing=await POST(request('PROCESS'));
		expect(processing.status).toBe(200);
		expect(current.status).toBe(FundingStatus.PROCESSING);
		expect(mocks.postDoubleEntry).not.toHaveBeenCalled();

		const completionInitiated=await startInternalPosting();
		expect(completionInitiated.status).toBe(202);
		expect(current.completionInitiatedById).toBe('admin-1');
		expect(current.completionProcessingReference).toMatch(/^INTERNAL_LEDGER:/);
		const selfConfirmation=await POST(request('COMPLETE',{confirmInternalPosting:true}));
		expect(selfConfirmation.status).toBe(403);
		expect(mocks.postWithdrawalDebitWithFee).not.toHaveBeenCalled();
		const completed=await confirmInternalPosting();
		expect(completed.status).toBe(200);
		expect(current.status).toBe(FundingStatus.COMPLETED);
		expect(mocks.postWithdrawalDebitWithFee).toHaveBeenCalledOnce();
		expect(mocks.postWithdrawalDebitWithFee).toHaveBeenCalledWith(tx,expect.objectContaining({
			reference:`FUNDING:${withdrawalId}:INTERNAL_WITHDRAWAL`,
			userAccountId:'user-ledger',payoutAccountId:'withdrawal-clearing',feeAccountId:'withdrawal-fee',
			grossAmount:new Prisma.Decimal('30000.00'),netPayout:new Prisma.Decimal('27000.00'),feeAmount:new Prisma.Decimal('3000.00'),
		}));
	});

	it('rejects approval confirmation by the administrator who staged the withdrawal',async()=>{
		await initiateApproval();
		mocks.requireFinancialReviewer.mockResolvedValue({id:'admin-1',role:'ADMIN'});

		const response=await POST(request('APPROVE'));

		expect(response.status).toBe(403);
		expect(current.status).toBe(FundingStatus.PENDING_REVIEW);
		expect(mocks.postWithdrawalDebitWithFee).not.toHaveBeenCalled();
	});

	it('queues one SMS only for the committed approval confirmation',async()=>{
		const approvalKey=newKey();
		mocks.requireFinancialReviewer.mockResolvedValue({id:'admin-1',role:'ADMIN'});
		const approved=await POST(request('APPROVE',{},approvalKey));
		expect(approved.status).toBe(202);
		expect(mocks.enqueueWithdrawalApprovalSms).not.toHaveBeenCalled();
		mocks.requireFinancialReviewer.mockResolvedValue({id:'reviewer-1',role:'REVIEWER'});
		const confirmed=await POST(request('APPROVE'));
		expect(confirmed.status).toBe(200);
		expect(mocks.enqueueWithdrawalApprovalSms).toHaveBeenCalledOnce();
		expect(mocks.enqueueWithdrawalApprovalSms).toHaveBeenCalledWith(tx,expect.objectContaining({
			fundingRequestId:withdrawalId,
			reference:withdrawalId,
			amount:new Prisma.Decimal('30000.00'),
			feeAmount:new Prisma.Decimal('3000.00'),
			netAmount:new Prisma.Decimal('27000.00'),
			currency:'USD',
			netCurrency:'USD',
		}));

		mocks.requireFinancialReviewer.mockResolvedValue({id:'admin-1',role:'ADMIN'});
		const replay=await POST(request('APPROVE',{},approvalKey));
		expect(replay.status).toBe(202);
		expect((await replay.json()).replayed).toBe(true);
		mocks.requireFinancialReviewer.mockResolvedValue({id:'admin-1',role:'ADMIN'});
		const duplicate=await POST(request('APPROVE'));
		expect(duplicate.status).toBe(409);
		expect(mocks.enqueueWithdrawalApprovalSms).toHaveBeenCalledOnce();
	});

	it('requires explicit internal posting confirmation and does not debit twice',async()=>{
		await initiateApproval();
		await confirmApproval();
		current.status=FundingStatus.PROCESSING;
		mocks.requireFinancialReviewer.mockResolvedValue({id:'admin-1',role:'ADMIN'});
		const invalid=await POST(request('COMPLETE'));
		expect(invalid.status).toBe(400);
		expect(mocks.postDoubleEntry).not.toHaveBeenCalled();
		const initiated=await startInternalPosting();
		expect(initiated.status).toBe(202);
		const completed=await confirmInternalPosting();
		const body=await completed.json();
		expect(completed.status).toBe(200);
		expect(body.status).toBe(FundingStatus.COMPLETED);
		expect(body.settlementReference).toBe(`FUNDING:${withdrawalId}:INTERNAL_WITHDRAWAL`);
		expect(mocks.postWithdrawalDebitWithFee).toHaveBeenCalledTimes(1);
		expect(mocks.getRealWithdrawableBalance).toHaveBeenCalledWith(tx,'user-1',new Prisma.Decimal('100000.00'),withdrawalId);
	});

	it('does not debit a withdrawal when a concurrent approval status update wins',async()=>{
		await initiateApproval();
		tx.fundingRequest.updateMany.mockResolvedValueOnce({count:0});
		const response=await confirmApproval();
		expect(response.status).toBe(409);
		expect(current.status).toBe(FundingStatus.PENDING_REVIEW);
		expect(mocks.postWithdrawalDebitWithFee).not.toHaveBeenCalled();
	});

	it('does not approve a withdrawal that would consume paper-trading collateral',async()=>{
		mocks.getRealWithdrawableBalance.mockResolvedValue(new Prisma.Decimal('10.00'));

		const response=await POST(request('APPROVE'));

		expect(response.status).toBe(409);
		expect(mocks.postWithdrawalDebitWithFee).not.toHaveBeenCalled();
	});

	it('requires the $300 reserve to remain available after approval',async()=>{
		mocks.getRealWithdrawableBalance.mockResolvedValue(new Prisma.Decimal('30299.99'));

		const blocked=await POST(request('APPROVE'));
		expect(blocked.status).toBe(409);
		expect(mocks.postWithdrawalDebitWithFee).not.toHaveBeenCalled();

		mocks.getRealWithdrawableBalance.mockResolvedValue(new Prisma.Decimal('30300.00'));
		const approved=await POST(request('APPROVE'));
		expect(approved.status).toBe(202);
		expect(mocks.postWithdrawalDebitWithFee).not.toHaveBeenCalled();
	});

	it('blocks legacy requests outside the configured payout range at completion',async()=>{
		current.status=FundingStatus.PROCESSING;
		current.amount=new Prisma.Decimal('29999.99');
		const belowMinimum=await POST(request('COMPLETE',{confirmInternalPosting:true}));
		expect(belowMinimum.status).toBe(409);
		expect((await belowMinimum.json()).error).toContain('$30,000');
		expect(mocks.postWithdrawalDebitWithFee).not.toHaveBeenCalled();

		current.amount=new Prisma.Decimal('300000.01');
		const aboveMaximum=await POST(request('COMPLETE',{confirmInternalPosting:true}));
		expect(aboveMaximum.status).toBe(409);
		expect((await aboveMaximum.json()).error).toContain('$300,000');
		expect(mocks.postWithdrawalDebitWithFee).not.toHaveBeenCalled();
	});

	it('re-stages a legacy payout confirmation as internal before posting',async()=>{
		const processPending=await POST(request('PROCESS'));
		expect(processPending.status).toBe(409);
		current.status=FundingStatus.PROCESSING;
		current.completionInitiatedById='legacy-admin';
		current.completionProcessingReference='old-external-reference';
		const initiated=await startInternalPosting();
		expect(initiated.status).toBe(202);
		expect(current.completionProcessingReference).toMatch(/^INTERNAL_LEDGER:/);
		const completed=await confirmInternalPosting();
		expect(completed.status).toBe(200);
		expect(mocks.postWithdrawalDebitWithFee).toHaveBeenCalledOnce();
	});

	it('releases rejected and failed reservations without ledger changes',async()=>{
		const rejected=await POST(request('REJECT',{note:'Destination details do not meet policy'}));
		expect(rejected.status).toBe(200);
		expect(current.status).toBe(FundingStatus.REJECTED);
		expect(mocks.enqueueWithdrawalApprovalSms).not.toHaveBeenCalled();
		expect(mocks.cancelWithdrawalApprovalSms).toHaveBeenCalledWith(tx,withdrawalId);
		expect(mocks.postWithdrawalDebitWithFee).not.toHaveBeenCalled();
		current.status=FundingStatus.PROCESSING;
		const failed=await POST(request('FAIL',{note:'Transfer was not accepted by the receiving institution'}));
		expect(failed.status).toBe(200);
		expect(current.status).toBe(FundingStatus.FAILED);
		expect(mocks.postWithdrawalDebitWithFee).not.toHaveBeenCalled();
	});

	it('locks the wallet before posting an idempotent refund for a failed payout',async()=>{
		current.status=FundingStatus.PROCESSING;
		tx.ledgerTransaction.findUnique.mockResolvedValue({id:'approved-debit'});

		const failed=await POST(request('FAIL',{note:'Receiving institution rejected the payout'}));

		expect(failed.status).toBe(200);
		expect(mocks.postWithdrawalRefund).toHaveBeenCalledWith(tx,expect.objectContaining({
			reference:'FUNDING:withdrawal-1:WITHDRAWAL_REFUND',userAccountId:'user-ledger',
		}));
		expect(tx.$queryRaw).toHaveBeenCalled();
	});

	it('uses a serializable transaction and prevents approval when other reservations consume the balance',async()=>{
		mocks.getRealWithdrawableBalance.mockResolvedValue(new Prisma.Decimal('10.00'));
		const response=await POST(request('APPROVE'));
		expect(response.status).toBe(409);
		expect(mocks.postDoubleEntry).not.toHaveBeenCalled();
		expect(mocks.transaction).toHaveBeenCalledWith(expect.any(Function),expect.objectContaining({isolationLevel:Prisma.TransactionIsolationLevel.Serializable}));
	});
});
