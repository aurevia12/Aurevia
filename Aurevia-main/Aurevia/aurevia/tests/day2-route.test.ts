import {beforeEach,describe,expect,it,vi} from 'vitest';
import {MarketDataError} from '@/lib/live-market';

const mocks=vi.hoisted(()=>({
	requireUser:vi.fn(),
	userFindUnique:vi.fn(),
	placeDay2Order:vi.fn(),
}));

vi.mock('@/lib/auth',()=>({requireUser:mocks.requireUser}));
vi.mock('@/lib/db',()=>({db:{user:{findUnique:mocks.userFindUnique}}}));
vi.mock('@/lib/request-security',()=>({isAllowedMutationOrigin:vi.fn(()=>true)}));
vi.mock('@/lib/distributed-rate-limit',()=>({distributedRateLimit:vi.fn()}));
vi.mock('@/lib/day2-service',()=>({
	Day2ServiceError:class Day2ServiceError extends Error{
		constructor(readonly code:string){super(code)}
	},
	getDay2Snapshot:vi.fn(),
	placeDay2Order:mocks.placeDay2Order,
}));

import {POST} from '@/app/api/day2/route';

function request(){
	return new Request('https://aurevia.test/api/day2',{
		method:'POST',
		headers:{'content-type':'application/json','Idempotency-Key':'day2-order-key-123'},
		body:JSON.stringify({instrumentId:'instrument-1',side:'BUY',quantity:'0.01'}),
	});
}

describe('Day2 order route',()=>{
	beforeEach(()=>{
		vi.clearAllMocks();
		mocks.requireUser.mockResolvedValue({id:'user-1'});
		mocks.userFindUnique.mockResolvedValue({status:'ACTIVE',role:'USER'});
	});

	it('reports unavailable historical market data instead of a generic order failure',async()=>{
		mocks.placeDay2Order.mockRejectedValue(new MarketDataError('Historical candles unavailable.',503));

		const response=await POST(request());

		expect(response.status).toBe(503);
		expect(await response.json()).toMatchObject({
			error:'Eligible historical market data is temporarily unavailable. No order was placed.',
		});
	});
});
