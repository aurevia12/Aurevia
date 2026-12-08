import {AccountMode} from '@prisma/client';
import {beforeEach,describe,expect,it,vi} from 'vitest';
import {MarketDataError} from '@/lib/live-market';

const mocks=vi.hoisted(()=>({
	requireUser:vi.fn(),
	findUnique:vi.fn(),
	orderFindMany:vi.fn(),
	placeOrder:vi.fn(),
}));

vi.mock('@/lib/auth',()=>({requireUser:mocks.requireUser}));
vi.mock('@/lib/db',()=>({db:{user:{findUnique:mocks.findUnique},order:{findMany:mocks.orderFindMany}}}));
vi.mock('@/lib/orders',()=>({placeOrder:mocks.placeOrder}));
vi.mock('@/lib/notifications',()=>({createNotification:vi.fn()}));

import {GET,POST} from '@/app/api/orders/route';

const payload={instrumentId:'instrument-1',side:'BUY',type:'MARKET',quantity:1,expectedPrice:100,observedAt:new Date().toISOString()};
const request=(accountMode?:AccountMode)=>new Request('http://localhost/api/orders',{method:'POST',headers:{'content-type':'application/json','Idempotency-Key':'route-order-key-001'},body:JSON.stringify({...payload,...(accountMode?{accountMode}:{})})});

describe('order route mode separation',()=>{
	beforeEach(()=>{
		vi.clearAllMocks();
		mocks.requireUser.mockResolvedValue({id:'user-1',accountMode:AccountMode.DEMO});
		mocks.findUnique.mockResolvedValue({accountMode:AccountMode.DEMO,status:'ACTIVE',role:'USER'});
		mocks.orderFindMany.mockResolvedValue([]);
		mocks.placeOrder.mockResolvedValue({id:'demo-order'});
	});

	it('keeps DEMO orders on Aurevia simulated execution',async()=>{
		const response=await POST(request());

		expect(response.status).toBe(201);
		expect(mocks.placeOrder).toHaveBeenCalledWith('user-1',AccountMode.DEMO,expect.objectContaining({instrumentId:'instrument-1'}),'route-order-key-001');
	});

	it('rejects malformed JSON as a client error without submitting an order',async()=>{
		const response=await POST(new Request('http://localhost/api/orders',{
			method:'POST',
			headers:{'content-type':'application/json','Idempotency-Key':'route-order-key-001'},
			body:'{',
		}));

		expect(response.status).toBe(400);
		expect(await response.json()).toMatchObject({error:'Invalid JSON request body.'});
		expect(mocks.placeOrder).not.toHaveBeenCalled();
	});

	it('rejects a forged REAL mode request while the database account is in DEMO mode',async()=>{
		const response=await POST(request(AccountMode.REAL));

		expect(response.status).toBe(409);
		expect(mocks.placeOrder).not.toHaveBeenCalled();
	});

	it('routes the database-confirmed REAL mode to Aurevia internal simulated execution',async()=>{
		mocks.requireUser.mockResolvedValue({id:'user-1',accountMode:AccountMode.DEMO});
		mocks.findUnique.mockResolvedValue({accountMode:AccountMode.REAL,status:'ACTIVE',role:'USER'});

		const response=await POST(request());

		expect(response.status).toBe(201);
		expect(mocks.placeOrder).toHaveBeenCalledWith('user-1',AccountMode.REAL,expect.objectContaining({instrumentId:'instrument-1'}),'route-order-key-001');
	});

	it('returns a clear validation error when an order is below the USD minimum',async()=>{
		mocks.placeOrder.mockRejectedValueOnce(new Error('MINIMUM_ORDER_NOTIONAL'));

		const response=await POST(request());

		expect(response.status).toBe(400);
		expect(await response.json()).toMatchObject({error:'Buy and partial-sell orders must be at least $50 USD at the current market price.'});
	});

	it('reports unavailable external quotes without implying an order was executed',async()=>{
		mocks.placeOrder.mockRejectedValueOnce(new MarketDataError('External market data is disabled.',503));

		const response=await POST(request());

		expect(response.status).toBe(503);
		expect(await response.json()).toMatchObject({error:'A fresh market quote is unavailable. No order was executed.'});
	});

	it('keeps provider account and execution identifiers out of customer order responses',async()=>{
		mocks.findUnique.mockResolvedValue({accountMode:AccountMode.REAL,status:'ACTIVE',role:'USER'});
		mocks.orderFindMany.mockResolvedValue([{
			id:'order-1',userId:'user-1',accountMode:AccountMode.REAL,providerName:'alpaca-paper',providerAccountId:'paper-account-secret',
			providerOrderId:'broker-order-id',providerClientOrderId:'client-order-id',providerStatus:'filled',providerReservedAmount:'100',
			reconciliationStatus:'CONFIRMED_BY_EXTERNAL_PROVIDER',reconciledAt:new Date(),idempotencyKey:'private-idempotency-key',
			status:'FILLED',instrument:{symbol:'AAPL'},executions:[{id:'execution-1',providerExecutionId:'provider-execution-id',providerOrderId:'broker-order-id',quantity:'1'}],
		}]);

		const response=await GET();
		const orders=await response.json();

		expect(response.status).toBe(200);
		expect(orders[0]).not.toHaveProperty('providerName');
		expect(orders[0]).not.toHaveProperty('providerAccountId');
		expect(orders[0]).not.toHaveProperty('providerOrderId');
		expect(orders[0]).not.toHaveProperty('idempotencyKey');
		expect(orders[0].executions[0]).not.toHaveProperty('providerExecutionId');
		expect(JSON.stringify(orders)).not.toContain('paper-account-secret');
	});

	it('marks an unposted confirmed fill as requiring review without exposing reconciliation metadata',async()=>{
		mocks.findUnique.mockResolvedValue({accountMode:AccountMode.REAL,status:'ACTIVE',role:'USER'});
		mocks.orderFindMany.mockResolvedValue([{
			id:'order-1',userId:'user-1',accountMode:AccountMode.REAL,status:'FILLED',filledQuantity:'0',
			reconciliationStatus:'RECONCILIATION_REQUIRED',providerStatus:'filled',instrument:{symbol:'AAPL'},executions:[],
		}]);

		const response=await GET();
		const orders=await response.json();

		expect(orders[0]).toMatchObject({status:'REQUIRES_REVIEW',reviewRequired:true});
		expect(orders[0]).not.toHaveProperty('reconciliationStatus');
		expect(orders[0]).not.toHaveProperty('providerStatus');
	});

	it('does not misreport an order-store failure as an authentication failure',async()=>{
		mocks.findUnique.mockRejectedValueOnce(new Error('database unavailable'));

		const response=await GET();

		expect(response.status).toBe(503);
		expect(await response.json()).toMatchObject({error:'Unable to retrieve orders.'});
		expect(response.headers.get('Cache-Control')).toBe('private, no-store');
	});

	it('returns unauthorized only when the authentication layer rejects the session',async()=>{
		mocks.requireUser.mockRejectedValueOnce(new Error('UNAUTHORIZED'));

		const response=await GET();

		expect(response.status).toBe(401);
		expect(await response.json()).toMatchObject({error:'Unauthorized'});
	});
});
