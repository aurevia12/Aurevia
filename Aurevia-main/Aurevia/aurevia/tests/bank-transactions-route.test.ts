import {AccountMode,EntryType,Prisma,UserStatus} from '@prisma/client';
import {beforeEach,describe,expect,it,vi} from 'vitest';

const mocks=vi.hoisted(()=>({
	requireUser:vi.fn(),
	userFindUnique:vi.fn(),
	ledgerAccountFindUniqueOrThrow:vi.fn(),
	transactionCount:vi.fn(),
	transactionFindMany:vi.fn(),
	ledgerEntryGroupBy:vi.fn(),
	ensureUserLedger:vi.fn(),
	balance:vi.fn(),
}));

vi.mock('@/lib/auth',()=>({requireUser:mocks.requireUser}));
vi.mock('@/lib/db',()=>({db:{
	user:{findUnique:mocks.userFindUnique},
	ledgerAccount:{findUniqueOrThrow:mocks.ledgerAccountFindUniqueOrThrow},
	ledgerTransaction:{count:mocks.transactionCount,findMany:mocks.transactionFindMany},
	ledgerEntry:{groupBy:mocks.ledgerEntryGroupBy},
}}));
vi.mock('@/lib/ledger',()=>({ensureUserLedger:mocks.ensureUserLedger,balance:mocks.balance}));

import {GET} from '@/app/api/bank/transactions/route';

const transaction=(id:string,date:string,type:'DEBIT'|'CREDIT',amount:string)=>({
	id,reference:`REAL:${id}`,description:`Internal transfer ${id}`,createdAt:new Date(date),
	entries:[{type,amount:new Prisma.Decimal(amount),account:{currency:'USD'}}],
	walletOperation:null,bankOperation:null,cryptoDeposit:null,
});

beforeEach(()=>{
	vi.clearAllMocks();
	mocks.requireUser.mockResolvedValue({id:'user-1'});
	mocks.userFindUnique.mockResolvedValue({accountMode:AccountMode.REAL,status:UserStatus.ACTIVE,role:'USER'});
	mocks.ensureUserLedger.mockResolvedValue({id:'user-real-usd'});
	mocks.ledgerAccountFindUniqueOrThrow.mockResolvedValue({startingBalance:new Prisma.Decimal(0),currency:'USD'});
	mocks.transactionCount.mockResolvedValue(2);
	mocks.transactionFindMany.mockResolvedValue([
		transaction('new','2026-03-02T12:00:00.000Z','CREDIT','20.00'),
		transaction('old','2026-03-01T12:00:00.000Z','DEBIT','10.00'),
	]);
	mocks.ledgerEntryGroupBy.mockResolvedValue([]);
	mocks.balance.mockResolvedValue(new Prisma.Decimal('10.00'));
});

describe('customer REAL bank transaction history',()=>{
	it('calculates balances from the full unfiltered ledger history',async()=>{
		const response=await GET(new Request('https://aurevia.test/api/bank/transactions'));
		const body=await response.json();

		expect(response.status).toBe(200);
		expect(body.runningBalanceAvailable).toBe(true);
		expect(body.transactions.map((row:{runningBalance:string|null})=>row.runningBalance)).toEqual(['10','-10']);
	});

	it('returns actual ledger entries, hides balances for filtered results, and validates filters',async()=>{
		const response=await GET(new Request('https://aurevia.test/api/bank/transactions?page=1&type=CREDIT&status=COMPLETED&from=2026-03-01&to=2026-03-02&search=transfer'));
		const body=await response.json();

		expect(response.status).toBe(200);
		expect(body.transactions.map((row:{reference:string})=>row.reference)).toEqual(['REAL:new','REAL:old']);
		expect(body.runningBalanceAvailable).toBe(false);
		expect(body.transactions.map((row:{runningBalance:string|null})=>row.runningBalance)).toEqual([null,null]);
		expect(body.transactions[0]).toMatchObject({status:'COMPLETED',category:'INTERNAL_LEDGER'});
		expect(body.transactions[0].entries[0]).toMatchObject({type:EntryType.CREDIT,amount:'20',currency:'USD'});
		const query=mocks.transactionFindMany.mock.calls[0][0];
		expect(query.skip).toBe(0);
		expect(query.take).toBe(20);
		expect(query.where.AND).toEqual(expect.arrayContaining([
			expect.objectContaining({entries:{some:{accountId:'user-real-usd',type:EntryType.CREDIT}}}),
			expect.objectContaining({createdAt:{gte:new Date('2026-03-01T00:00:00.000Z'),lte:new Date('2026-03-02T23:59:59.999Z')}}),
		]));
	});

	it('rejects impossible calendar dates instead of normalizing them',async()=>{
		const response=await GET(new Request('https://aurevia.test/api/bank/transactions?from=2026-02-31'));

		expect(response.status).toBe(400);
		expect(mocks.transactionFindMany).not.toHaveBeenCalled();
	});
});
