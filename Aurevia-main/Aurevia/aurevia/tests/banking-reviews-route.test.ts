import {beforeEach,describe,expect,it,vi} from 'vitest';

const mocks=vi.hoisted(()=>({requireAdmin:vi.fn(),transaction:vi.fn(),assertActiveBankAdmin:vi.fn()}));

vi.mock('@/lib/auth',()=>({requireAdmin:mocks.requireAdmin}));
vi.mock('@/lib/db',()=>({db:{$transaction:mocks.transaction}}));
vi.mock('@/lib/platform-bank',()=>({assertActiveBankAdmin:mocks.assertActiveBankAdmin}));

import {PATCH} from '@/app/api/admin/banking/reviews/route';

describe('administrative banking reviews',()=>{
	beforeEach(()=>{
		vi.clearAllMocks();
		mocks.requireAdmin.mockResolvedValue({id:'admin-1'});
		mocks.assertActiveBankAdmin.mockResolvedValue(undefined);
	});

	it('clears a pending internal banking review with an audited note',async()=>{
		let review={id:'review-1',status:'PENDING',reference:'WALLET:test',amount:'10000',currency:'USD'};
		mocks.transaction.mockImplementation(async (callback:(tx:unknown)=>Promise<unknown>)=>callback({
			bankingReview:{
				findUnique:vi.fn().mockResolvedValue(review),
				update:vi.fn(async()=>{review={...review,status:'CLEARED'};return review;}),
			},
			auditLog:{create:vi.fn()},
		}));
		const response=await PATCH(new Request('https://aurevia.test/api/admin/banking/reviews',{
			method:'PATCH',
			headers:{'content-type':'application/json'},
			body:JSON.stringify({id:'review-1',action:'CLEAR',note:'Verified against the internal ledger and customer profile.'}),
		}));
		expect(response.status).toBe(200);
		expect((await response.json()).review.status).toBe('CLEARED');
	});

	it('requires a meaningful review note',async()=>{
		const response=await PATCH(new Request('https://aurevia.test/api/admin/banking/reviews',{
			method:'PATCH',
			headers:{'content-type':'application/json'},
			body:JSON.stringify({id:'review-1',action:'ESCALATE',note:' '}),
		}));
		expect(response.status).toBe(400);
	});
});
