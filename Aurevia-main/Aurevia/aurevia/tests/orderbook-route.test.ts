import {beforeEach,describe,expect,it,vi} from 'vitest';
import {MarketDataError} from '@/lib/live-market';

const mocks=vi.hoisted(()=>({
	requireUser:vi.fn(),
	userFindUnique:vi.fn(),
	instrumentFindUnique:vi.fn(),
	marketQuote:vi.fn(),
	topOfBook:vi.fn(),
}));

vi.mock('@/lib/auth',()=>({requireUser:mocks.requireUser}));
vi.mock('@/lib/db',()=>({db:{
	user:{findUnique:mocks.userFindUnique},
	instrument:{findUnique:mocks.instrumentFindUnique},
}}));
vi.mock('@/lib/config/env',()=>({getServerConfiguration:()=>({marketData:{twelveDataApiKey:'configured',twelveDataBaseUrl:'https://api.twelvedata.com'}})}));
vi.mock('@/lib/market-data-service',()=>({getAdditionalMarketProviderKeys:vi.fn(()=>({twelveDataApiKey:'configured'})),getMarketQuoteWithFallback:mocks.marketQuote}));
vi.mock('@/lib/free-market-quotes',()=>({getFreeMarketTopOfBook:mocks.topOfBook}));
vi.mock('@/lib/live-market',async importOriginal=>{
	const actual=await importOriginal<typeof import('@/lib/live-market')>();
	return {...actual,getMarketQuote:mocks.marketQuote};
});

import {GET} from '@/app/api/orderbook/route';

function request(){return new Request('https://aurevia.test/api/orderbook?instrumentId=instrument-1');}
function providerQuote(overrides:Record<string,unknown>={}){
	return {
		price:100,bid:99,ask:101,change:1,changePercent:1,updatedAt:new Date().toISOString(),
		source:'Twelve Data',marketStatus:'UNKNOWN',isStale:false,...overrides,
	};
}

describe('mode-scoped order book route',()=>{
	beforeEach(()=>{
		vi.clearAllMocks();
		mocks.requireUser.mockResolvedValue({id:'user-1'});
		mocks.userFindUnique.mockResolvedValue({accountMode:'REAL',status:'ACTIVE'});
		mocks.instrumentFindUnique.mockResolvedValue({id:'instrument-1',symbol:'AAPL',price:100,tickSize:0.01});
		mocks.marketQuote.mockResolvedValue(providerQuote());
		mocks.topOfBook.mockResolvedValue(null);
	});

	it('returns provider best bid and ask without presenting Level 2 depth in REAL mode',async()=>{
		const response=await GET(request());
		const result=await response.json();

		expect(response.status).toBe(200);
		expect(result).toMatchObject({
			kind:'TOP_OF_BOOK',symbol:'AAPL',last:100,bid:99,ask:101,spread:2,
			source:'Twelve Data',depthAvailable:false,
		});
		expect(result).not.toHaveProperty('bids');
		expect(result).not.toHaveProperty('asks');
	});

	it('prefers a fresh provider top-of-book snapshot and reports its timestamp basis',async()=>{
		mocks.instrumentFindUnique.mockResolvedValue({id:'instrument-1',symbol:'BTCUSD',price:100,tickSize:0.01});
		mocks.topOfBook.mockResolvedValue({
			bid:99.5,ask:100.5,updatedAt:new Date().toISOString(),source:'Binance',timestampKind:'OBSERVED',isStale:false,
		});

		const response=await GET(request());
		const result=await response.json();

		expect(response.status).toBe(200);
		expect(result).toMatchObject({
			kind:'TOP_OF_BOOK',bid:99.5,ask:100.5,spread:1,source:'Binance',
			timestampKind:'OBSERVED',depthAvailable:false,
		});
	});

	it('keeps fresh bid and ask available when the last-trade quote provider fails',async()=>{
		mocks.instrumentFindUnique.mockResolvedValue({id:'instrument-1',symbol:'BTCUSD',price:100,tickSize:0.01});
		mocks.topOfBook.mockResolvedValue({
			bid:99.5,ask:100.5,updatedAt:new Date().toISOString(),source:'Binance',timestampKind:'OBSERVED',isStale:false,
		});
		mocks.marketQuote.mockRejectedValue(new MarketDataError('Quote provider unavailable.',503));

		const response=await GET(request());
		const result=await response.json();

		expect(response.status).toBe(200);
		expect(result).toMatchObject({kind:'TOP_OF_BOOK',bid:99.5,ask:100.5,last:null,source:'Binance'});
	});

	it('requests the provider quote and top-of-book concurrently',async()=>{
		let resolveQuote:(quote:ReturnType<typeof providerQuote>)=>void=()=>{};
		let resolveTopOfBook:(book:{bid:number;ask:number;updatedAt:string;source:'Binance';timestampKind:'OBSERVED';isStale:false})=>void=()=>{};
		mocks.marketQuote.mockImplementation(()=>new Promise(resolve=>{resolveQuote=resolve}));
		mocks.topOfBook.mockImplementation(()=>new Promise(resolve=>{resolveTopOfBook=resolve}));

		const responsePromise=GET(request());
		await new Promise(resolve=>setTimeout(resolve,0));
		expect(mocks.marketQuote).toHaveBeenCalledOnce();
		expect(mocks.topOfBook).toHaveBeenCalledOnce();
		resolveQuote(providerQuote());
		resolveTopOfBook({
			bid:99.5,ask:100.5,updatedAt:new Date().toISOString(),source:'Binance',timestampKind:'OBSERVED',isStale:false,
		});

		const response=await responsePromise;
		expect(response.status).toBe(200);
	});

	it('rejects internal reference marks instead of displaying them as market data',async()=>{
		mocks.marketQuote.mockResolvedValue(providerQuote({source:'Aurevia Internal'}));

		const response=await GET(request());
		const result=await response.json();

		expect(response.status).toBe(503);
		expect(result).toMatchObject({error:'A fresh market quote is unavailable.'});
	});

	it('explains when a live quote provider does not supply bid and ask',async()=>{
		mocks.marketQuote.mockResolvedValue(providerQuote({bid:null,ask:null}));

		const response=await GET(request());
		const result=await response.json();

		expect(result).toMatchObject({
			kind:'TOP_OF_BOOK',bid:null,ask:null,source:null,quoteSource:'Twelve Data',
			error:expect.stringContaining('unavailable from the active provider'),
		});
	});

	it('preserves provider-unavailable status for REAL quotes',async()=>{
		mocks.marketQuote.mockRejectedValue(new MarketDataError('Twelve Data quotes are not configured or available.',503));

		const response=await GET(request());
		const result=await response.json();

		expect(response.status).toBe(503);
		expect(result).toMatchObject({error:'Market quotes are temporarily unavailable.'});
	});

	it('uses the same external provider order book in DEMO mode',async()=>{
		mocks.userFindUnique.mockResolvedValue({accountMode:'DEMO',status:'ACTIVE'});

		const response=await GET(request());
		const result=await response.json();

		expect(response.status).toBe(200);
		expect(result).toMatchObject({kind:'TOP_OF_BOOK',symbol:'AAPL',source:'Twelve Data'});
		expect(result).not.toHaveProperty('bids');
		expect(result).not.toHaveProperty('asks');
		expect(mocks.marketQuote).toHaveBeenCalledOnce();
	});
});
