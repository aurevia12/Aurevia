import {AccountMode,LoanInstallmentStatus,LoanStatus,Prisma} from '@prisma/client';
import {beforeEach,describe,expect,it,vi} from 'vitest';

const mocks=vi.hoisted(()=>({
	requireAdmin:vi.fn(),transaction:vi.fn(),ensureUserLedger:vi.fn(),ensureSystemAccount:vi.fn(),balance:vi.fn(),
	postGrossCreditWithFee:vi.fn(),postLoanRepayment:vi.fn(),createNotification:vi.fn(),
	lockRealWalletCurrencies:vi.fn(),getRealWalletReservations:vi.fn(),availableWalletAmount:vi.fn(),jsonSafe:vi.fn((value:unknown)=>value),
}));

vi.mock('@/lib/auth',()=>({requireAdmin:mocks.requireAdmin}));
vi.mock('@/lib/db',()=>({db:{$transaction:mocks.transaction}}));
vi.mock('@/lib/ledger',()=>({
	balance:mocks.balance,ensureSystemAccount:mocks.ensureSystemAccount,ensureUserLedger:mocks.ensureUserLedger,
	postGrossCreditWithFee:mocks.postGrossCreditWithFee,postLoanRepayment:mocks.postLoanRepayment,
	roundUsdAmount:(value:string|number)=>new Prisma.Decimal(value).toDecimalPlaces(2,Prisma.Decimal.ROUND_HALF_UP),
}));
vi.mock('@/lib/real-wallet-reservations',()=>({
	lockRealWalletCurrencies:mocks.lockRealWalletCurrencies,
	getRealWalletReservations:mocks.getRealWalletReservations,
	availableWalletAmount:mocks.availableWalletAmount,
}));
vi.mock('@/lib/notifications',()=>({createNotification:mocks.createNotification}));
vi.mock('@/lib/serializers',()=>({jsonSafe:mocks.jsonSafe}));

import {PATCH} from '@/app/api/admin/community/loans/route';

const loanId='loan-1';
const installmentId='installment-1';
const admin={id:'admin-1'};
let loan:Record<string,unknown>;
let installment:Record<string,unknown>;
let tx:Record<string,Record<string,ReturnType<typeof vi.fn>>>;
let auditRecords:Array<{id:string;action:string;entity:string;entityId:string;metadata:Record<string,unknown>}>;
const key=()=>crypto.randomUUID();

function request(action:string,extra:Record<string,unknown>={},idempotencyKey=key()){
	return new Request('https://aurevia.test/api/admin/community/loans',{method:'PATCH',headers:{'content-type':'application/json','Idempotency-Key':idempotencyKey},body:JSON.stringify({id:loanId,action,...extra})});
}

beforeEach(()=>{
	vi.clearAllMocks();
	auditRecords=[];
	loan={
		id:loanId,userId:'borrower-1',principal:new Prisma.Decimal('1000'),currency:'USD',
		processingFeePercent:new Prisma.Decimal('2'),processingFeeAmount:null,netDisbursedAmount:null,
		termMonths:12,status:LoanStatus.APPROVED,disbursementReference:null,
		installments:[],
	};
	installment={
		id:installmentId,loanId,number:1,status:LoanInstallmentStatus.UPCOMING,
		dueAt:new Date('2026-03-01T00:00:00.000Z'),
		principalAmount:new Prisma.Decimal('75'),interestAmount:new Prisma.Decimal('13.85'),
		totalAmount:new Prisma.Decimal('88.85'),lateFeeAmount:new Prisma.Decimal('0'),ledgerReference:null,
	};
	tx={
		auditLog:{
			findFirst:vi.fn(async({where}:{where:{action:string;entity:string;entityId:string;metadata:{path:string[];equals:string}}})=>
				auditRecords.find(record=>record.action===where.action&&record.entity===where.entity&&record.entityId===where.entityId&&record.metadata[where.metadata.path[0]]===where.metadata.equals)??null),
			create:vi.fn(async({data}:{data:{action:string;entity:string;entityId:string;metadata:Record<string,unknown>}})=>{
				const record={...data,id:`audit-${auditRecords.length+1}`};auditRecords.push(record);return record;
			}),
		},
		communityLoan:{
			findUnique:vi.fn(async()=>loan),
			findUniqueOrThrow:vi.fn(async()=>loan),
			updateMany:vi.fn(async({where,data}:{where:{status:LoanStatus;disbursementReference?:null};data:Record<string,unknown>})=>{
				if(loan.status!==where.status||('disbursementReference'in where&&loan.disbursementReference!==where.disbursementReference))return {count:0};
				loan={...loan,...data};return {count:1};
			}),
			update:vi.fn(async({data}:{data:Record<string,unknown>})=>{loan={...loan,...data};return loan}),
		},
		communityLoanInstallment:{
			createMany:vi.fn(async()=>({count:12})),
			findUnique:vi.fn(async()=>installment),
			updateMany:vi.fn(async({where,data}:{where:{id:string;status:LoanInstallmentStatus;ledgerReference:null};data:Record<string,unknown>})=>{
				if(installment.id!==where.id||installment.status!==where.status||installment.ledgerReference!==where.ledgerReference)return {count:0};
				installment={...installment,...data};return {count:1};
			}),
			count:vi.fn(async()=>installment.status===LoanInstallmentStatus.UPCOMING?1:0),
		},
		communityLoanPayment:{create:vi.fn(async()=>({id:'payment-1'}))},
		user:{findUnique:vi.fn(async()=>({status:'ACTIVE'}))},
	};
	mocks.requireAdmin.mockResolvedValue(admin);
	mocks.transaction.mockImplementation(async(callback:(transaction:unknown)=>Promise<unknown>)=>callback(tx));
	mocks.ensureUserLedger.mockResolvedValue({id:'borrower-real-ledger'});
	mocks.ensureSystemAccount.mockImplementation(async(_transaction:unknown,code:string)=>({id:code}));
	mocks.balance.mockResolvedValue(new Prisma.Decimal('500'));
	mocks.postGrossCreditWithFee.mockResolvedValue(undefined);
	mocks.postLoanRepayment.mockResolvedValue(undefined);
	mocks.createNotification.mockResolvedValue(undefined);
	mocks.lockRealWalletCurrencies.mockResolvedValue([]);
	mocks.getRealWalletReservations.mockResolvedValue({});
	mocks.availableWalletAmount.mockReturnValue(new Prisma.Decimal('500'));
});

describe('admin community loan ledger actions',()=>{
	it('posts an approved loan to the borrower REAL wallet and replays idempotently',async()=>{
		const idempotencyKey=key();
		const first=await PATCH(request('DISBURSE',{note:'Internal loan ledger credit'},idempotencyKey));
		expect(first.status).toBe(200);
		expect(mocks.ensureUserLedger).toHaveBeenCalledWith(tx,'borrower-1',AccountMode.REAL,'USD');
		expect(mocks.postGrossCreditWithFee).toHaveBeenCalledWith(tx,expect.objectContaining({
			reference:`COMMUNITY:LOAN:${loanId}:DISBURSED`,
			userAccountId:'borrower-real-ledger',
			grossAmount:new Prisma.Decimal('1000'),
			creditedAmount:new Prisma.Decimal('980'),
			feeAmount:new Prisma.Decimal('20'),
		}));
		expect(loan.status).toBe(LoanStatus.ACTIVE);
		expect(auditRecords[0].metadata).toMatchObject({internalLedgerPosting:true});

		const replay=await PATCH(request('DISBURSE',{note:'Internal loan ledger credit'},idempotencyKey));
		expect(replay.status).toBe(200);
		expect((await replay.json()).replayed).toBe(true);
		expect(mocks.postGrossCreditWithFee).toHaveBeenCalledOnce();
	});

	it('debits the REAL wallet for an installment and records internal ledger metadata',async()=>{
		loan={...loan,status:LoanStatus.ACTIVE};
		const response=await PATCH(request('RECORD_REPAYMENT',{installmentId,note:'Internal wallet repayment'}));
		expect(response.status).toBe(200);
		expect(mocks.lockRealWalletCurrencies).toHaveBeenCalledWith(tx,'borrower-1',['USD']);
		expect(mocks.postLoanRepayment).toHaveBeenCalledWith(tx,expect.objectContaining({
			reference:`COMMUNITY:LOAN:${loanId}:PAYMENT:1`,
			cashAccountId:'borrower-real-ledger',
			principalAmount:new Prisma.Decimal('75'),
			interestAmount:new Prisma.Decimal('13.85'),
			lateFeeAmount:new Prisma.Decimal('25'),
		}));
		expect(installment.status).toBe(LoanInstallmentStatus.PAID);
		expect(auditRecords[0].metadata).toMatchObject({internalLedgerPosting:true});
	});

	it('blocks a repayment when REAL-wallet available balance is insufficient',async()=>{
		loan={...loan,status:LoanStatus.ACTIVE};
		mocks.availableWalletAmount.mockReturnValue(new Prisma.Decimal('88.84'));
		const response=await PATCH(request('RECORD_REPAYMENT',{installmentId,note:'Internal wallet repayment'}));
		expect(response.status).toBe(409);
		expect(mocks.postLoanRepayment).not.toHaveBeenCalled();
		expect(installment.status).toBe(LoanInstallmentStatus.UPCOMING);
	});

	it('rejects legacy external settlement fields',async()=>{
		const response=await PATCH(request('DISBURSE',{
			note:'Old external settlement fields are no longer accepted',
			externalReference:'bank-transfer-123',
			externalAmount:'980.00',
			attestVerified:true,
		}));
		expect(response.status).toBe(400);
		expect(mocks.postGrossCreditWithFee).not.toHaveBeenCalled();
	});
});
