import {beforeEach,describe,expect,it,vi} from 'vitest';

const mocks=vi.hoisted(()=>({
	getConfiguration:vi.fn(),
	getProviders:vi.fn(),
	getQuote:vi.fn(),
}));

vi.mock('@/lib/config/env',()=>({getServerConfiguration:mocks.getConfiguration}));
vi.mock('@/lib/market-data-service',()=>({
	getAdditionalMarketProviderKeys:mocks.getProviders,
	getMarketQuoteWithFallback:mocks.getQuote,
}));

import {GET} from '@/app/api/live-markets/route';

beforeEach(()=>{
	vi.clearAllMocks();
	mocks.getConfiguration.mockReturnValue({marketData:{}});
	mocks.getProviders.mockReturnValue({});
	mocks.getQuote.mockImplementation(async asset=>({
		asset,price:200,change:1,changePercent:0.5,updatedAt:new Date().toISOString(),
		source:'Twelve Data',isStale:false,
	}));
});

describe('live-market quotes route',()=>{
	it('resolves and deduplicates catalogue ids, tickers, and instrument symbols',async()=>{
		const response=await GET(new Request('https://aurevia.test/api/live-markets?symbols=BTC,BTC%2FUSD,AAPL'));
		const result=await response.json();

		expect(response.status).toBe(200);
		expect(result).toMatchObject({source:'Twelve Data',marketDataStatus:'AVAILABLE'});
		expect(result.quotes.map((quote:{asset:{id:string}})=>quote.asset.id)).toEqual(['BTC','AAPL']);
		expect(mocks.getQuote).toHaveBeenCalledTimes(2);
	});

	it('returns unavailable only when no requested symbols are supported',async()=>{
		const response=await GET(new Request('https://aurevia.test/api/live-markets?symbols=AUR%2FUSD,UNKNOWN'));

		expect(await response.json()).toMatchObject({
			quotes:[],source:'Unavailable',marketDataStatus:'UNAVAILABLE',
		});
		expect(mocks.getQuote).not.toHaveBeenCalled();
	});

	it('does not expose internal simulated marks as market quotes',async()=>{
		mocks.getQuote.mockImplementation(async asset=>({
			asset,price:200,change:1,changePercent:0.5,updatedAt:new Date().toISOString(),
			source:'Aurevia Internal',isStale:false,
		}));

		const response=await GET(new Request('https://aurevia.test/api/live-markets?symbols=AAPL'));
		const result=await response.json();

		expect(result).toMatchObject({source:'Unavailable',marketDataStatus:'UNAVAILABLE'});
		expect(result.quotes[0]).not.toHaveProperty('price');
		expect(result.quotes[0]).toHaveProperty('error');
	});

	it('keeps stale external quotes visible so closed markets can be labeled stale',async()=>{
		mocks.getQuote.mockImplementation(async asset=>({
			asset,price:200,change:1,changePercent:0.5,updatedAt:'2026-12-11T21:00:00.000Z',
			source:'Twelve Data',isStale:true,staleReason:'Market is closed.',
		}));

		const response=await GET(new Request('https://aurevia.test/api/live-markets?symbols=AAPL'));
		const result=await response.json();

		expect(result).toMatchObject({marketDataStatus:'STALE'});
		expect(result.quotes[0]).toMatchObject({
			asset:{id:'AAPL'},
			price:200,
			isStale:true,
			source:'Twelve Data',
		});
	});
});
