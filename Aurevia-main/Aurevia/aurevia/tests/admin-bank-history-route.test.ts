import {BankOperationStatus,BankOperationType,EntryType,Prisma} from '@prisma/client';
import {beforeEach,describe,expect,it,vi} from 'vitest';

const mocks=vi.hoisted(()=>({
	requireAdmin:vi.fn(),
	accountFindMany:vi.fn(),
	bankOperationFindMany:vi.fn(),
	bankOperationCount:vi.fn(),
	bankOperationGroupBy:vi.fn(),
	ledgerAccountFindMany:vi.fn(),
	ledgerEntryGroupBy:vi.fn(),
	getTreasuryAvailable:vi.fn(),
	getRealWithdrawableBalance:vi.fn(),
}));

vi.mock('@/lib/auth',()=>({requireAdmin:mocks.requireAdmin}));
vi.mock('@/lib/db',()=>({db:{
	bankAccount:{findMany:mocks.accountFindMany},
	bankOperation:{findMany:mocks.bankOperationFindMany,count:mocks.bankOperationCount,groupBy:mocks.bankOperationGroupBy},
	ledgerAccount:{findMany:mocks.ledgerAccountFindMany},
	ledgerEntry:{groupBy:mocks.ledgerEntryGroupBy},
}}));
vi.mock('@/lib/platform-bank',()=>({getTreasuryAvailable:mocks.getTreasuryAvailable}));
vi.mock('@/lib/real-withdrawals',()=>({getRealWithdrawableBalance:mocks.getRealWithdrawableBalance}));

import {GET} from '@/app/api/admin/bank/route';

beforeEach(()=>{
	vi.clearAllMocks();
	mocks.requireAdmin.mockResolvedValue({id:'admin-1',role:'ADMIN'});
	mocks.accountFindMany.mockResolvedValue([]);
	mocks.bankOperationFindMany.mockImplementation((args:{include?:{ledgerTransaction?:unknown}})=>args.include?.ledgerTransaction?[
		{id:'operation-1',reference:'BANK:WALLET_CREDIT:123',type:BankOperationType.WALLET_CREDIT,direction:null,status:BankOperationStatus.POSTED,userId:'user-1',amount:new Prisma.Decimal('25.00'),currency:'USD',sourceClassification:'INTERNAL_ADJUSTMENT',reason:'Approved internal wallet credit',createdAt:new Date('2026-03-02T12:00:00.000Z'),initiatedById:'admin-1',reviewedAt:new Date('2026-03-02T12:01:00.000Z'),user:{id:'user-1',name:'Customer',email:'customer@example.test'},initiatedBy:{name:'Primary Admin',email:'admin@example.test'},reviewedBy:{name:'Reviewer',email:'reviewer@example.test'},ledgerTransaction:{id:'ledger-transaction-1',entries:[
			{type:EntryType.DEBIT,amount:new Prisma.Decimal('25.00'),account:{currency:'USD'}},
			{type:EntryType.CREDIT,amount:new Prisma.Decimal('25.00'),account:{currency:'USD'}},
		]}},
	]:[]);
	mocks.bankOperationCount.mockResolvedValue(21);
	mocks.bankOperationGroupBy.mockResolvedValue([]);
	mocks.ledgerAccountFindMany.mockResolvedValue([]);
	mocks.ledgerEntryGroupBy.mockResolvedValue([]);
	mocks.getTreasuryAvailable.mockResolvedValue(new Prisma.Decimal('100.00'));
	mocks.getRealWithdrawableBalance.mockResolvedValue(new Prisma.Decimal('0.00'));
});

describe('administrator bank operation history',()=>{
	it('filters and paginates history while including actual ledger postings',async()=>{
		const response=await GET(new Request('https://aurevia.test/api/admin/bank?activitySearch=credit&type=WALLET_CREDIT&status=POSTED&page=2&from=2026-03-01&to=2026-03-02'));
		const body=await response.json();

		expect(response.status).toBe(200);
		expect(body.history).toMatchObject({page:2,pageSize:20,pageCount:2,totalCount:21,status:'POSTED'});
		expect(body.recentOperations[0].ledgerTransaction.entries).toHaveLength(2);
		expect(body.recentOperations[0].reviewedBy.email).toBe('reviewer@example.test');
		const query=mocks.bankOperationFindMany.mock.calls.find(call=>call[0].include?.ledgerTransaction)?.[0];
		expect(query.skip).toBe(20);
		expect(query.take).toBe(20);
		expect(query.where).toMatchObject({
			status:BankOperationStatus.POSTED,
			type:BankOperationType.WALLET_CREDIT,
			createdAt:{gte:new Date('2026-03-01T00:00:00.000Z'),lte:new Date('2026-03-02T23:59:59.999Z')},
		});
		expect(query.where.AND[0].OR).toEqual(expect.arrayContaining([
			{reference:{contains:'credit',mode:'insensitive'}},
			{reason:{contains:'credit',mode:'insensitive'}},
		]));
	});

	it('rejects invalid status filters before querying history',async()=>{
		const response=await GET(new Request('https://aurevia.test/api/admin/bank?status=UNKNOWN'));

		expect(response.status).toBe(400);
		expect(mocks.bankOperationFindMany).not.toHaveBeenCalled();
	});
});
