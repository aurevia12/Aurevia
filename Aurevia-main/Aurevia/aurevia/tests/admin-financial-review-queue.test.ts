import {beforeEach,describe,expect,it,vi} from 'vitest';

const mocks=vi.hoisted(()=>({
	requireFinancialReviewer:vi.fn(),
	fundingFindMany:vi.fn(),
	bankOperationFindMany:vi.fn(),
	cryptoDepositFindMany:vi.fn(),
}));

vi.mock('@/lib/auth',()=>({requireFinancialReviewer:mocks.requireFinancialReviewer}));
vi.mock('@/lib/db',()=>({db:{
	fundingRequest:{findMany:mocks.fundingFindMany},
	bankOperation:{findMany:mocks.bankOperationFindMany},
	cryptoDeposit:{findMany:mocks.cryptoDepositFindMany},
}}));

import {GET} from '@/app/api/admin/reviews/financial/route';

beforeEach(()=>{
	vi.clearAllMocks();
	mocks.requireFinancialReviewer.mockResolvedValue({id:'reviewer-1',role:'REVIEWER'});
	mocks.fundingFindMany.mockResolvedValue([]);
	mocks.bankOperationFindMany.mockResolvedValue([]);
	mocks.cryptoDepositFindMany.mockResolvedValue([]);
});

describe('restricted financial review queue',()=>{
	it('returns only staged finance queues to a REVIEWER',async()=>{
		const response=await GET();
		const body=await response.json();

		expect(response.status).toBe(200);
		expect(body).toEqual({
			deposits:[],
			withdrawalApprovals:[],
			withdrawalCompletions:[],
			bankOperations:[],
			cryptoDeposits:[],
		});
		expect(mocks.fundingFindMany).toHaveBeenCalledTimes(3);
		expect(mocks.bankOperationFindMany).toHaveBeenCalledOnce();
		expect(mocks.cryptoDepositFindMany).toHaveBeenCalledOnce();
	});

	it('denies the primary ADMIN and does not query staged financial records',async()=>{
		mocks.requireFinancialReviewer.mockResolvedValue({id:'admin-1',role:'ADMIN'});

		const response=await GET();

		expect(response.status).toBe(403);
		expect(mocks.fundingFindMany).not.toHaveBeenCalled();
		expect(mocks.bankOperationFindMany).not.toHaveBeenCalled();
		expect(mocks.cryptoDepositFindMany).not.toHaveBeenCalled();
	});
});
