import {beforeEach,describe,expect,it,vi} from 'vitest';

const mocks=vi.hoisted(()=>({
	requireUser:vi.fn(),
	userFindUnique:vi.fn(),
}));

vi.mock('@/lib/auth',()=>({requireUser:mocks.requireUser}));
vi.mock('@/lib/db',()=>({
	db:{
		user:{findUnique:mocks.userFindUnique},
	},
}));

import {GET} from '@/app/api/funding/options/route';

beforeEach(()=>{
	vi.clearAllMocks();
	mocks.requireUser.mockResolvedValue({id:'user-1'});
	mocks.userFindUnique.mockResolvedValue({accountMode:'REAL',status:'ACTIVE'});
});

describe('internal wallet funding options',()=>{
	it('exposes REAL funding and withdrawal workflows through the internal ledger',async()=>{
		const response=await GET();
		const result=await response.json();

		expect(response.status).toBe(200);
		expect(result.accountMode).toBe('REAL');
		expect(result.realFundingAvailable).toBe(true);
		expect(result.realWithdrawalAvailable).toBe(true);
		expect(result.internalLedgerOnly).toBe(true);
		expect(result).not.toHaveProperty('methods');
	});

	it('preserves the separate DEMO virtual wallet mode',async()=>{
		mocks.userFindUnique.mockResolvedValue({accountMode:'DEMO',status:'ACTIVE'});

		const response=await GET();
		const result=await response.json();

		expect(response.status).toBe(200);
		expect(result.accountMode).toBe('DEMO');
		expect(result.fundingStatus).toBe('DEMO');
		expect(result.realFundingAvailable).toBe(false);
		expect(result.realWithdrawalAvailable).toBe(false);
		expect(result.internalLedgerOnly).toBe(true);
	});

	it('requires an active account',async()=>{
		mocks.userFindUnique.mockResolvedValue({accountMode:'REAL',status:'SUSPENDED'});

		const response=await GET();

		expect(response.status).toBe(403);
	});
});
