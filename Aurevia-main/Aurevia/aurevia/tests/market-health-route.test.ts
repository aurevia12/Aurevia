import {afterEach,describe,expect,it,vi} from 'vitest';
import {GET} from '@/app/api/health/market/route';
import {probeFreeMarketProviders} from '@/lib/free-market-quotes';

vi.mock('@/lib/free-market-quotes',()=>({
	probeFreeMarketProviders:vi.fn(),
}));

afterEach(()=>{
	vi.clearAllMocks();
	vi.useRealTimers();
});

describe('market health route',()=>{
	it('reports partial provider outages as degraded without exposing quote data',async()=>{
		vi.mocked(probeFreeMarketProviders).mockResolvedValue([
			{source:'Frankfurter',sampleSymbol:'EURUSD',status:'HEALTHY',configured:true,available:true,responseTimeMs:25,lastSuccessfulUpdateAt:'2026-11-29T12:00:00.000Z',freshness:'CURRENT',feedType:'LIVE',rateLimitStatus:'CLEAR',checkedAt:new Date().toISOString()},
			{source:'Yahoo Finance',sampleSymbol:'SPX',status:'HEALTHY',configured:true,available:true,responseTimeMs:80,lastSuccessfulUpdateAt:'2026-11-29T12:00:00.000Z',freshness:'CURRENT',feedType:'LIVE',rateLimitStatus:'CLEAR',checkedAt:new Date().toISOString()},
			{source:'Binance',sampleSymbol:'BTC',status:'FAILING',configured:true,available:false,responseTimeMs:100,lastSuccessfulUpdateAt:null,freshness:'UNKNOWN',feedType:'UNAVAILABLE',rateLimitStatus:'UNKNOWN',checkedAt:new Date().toISOString(),reason:'NO_FRESH_QUOTE'},
		]);

		const response=await GET();
		const body=await response.json();

		expect(response.status).toBe(200);
		expect(body.status).toBe('DEGRADED');
		expect(body.providers).toHaveLength(3);
		expect(body.providers[0]).toMatchObject({
			source:'Frankfurter',
			status:'HEALTHY',
			available:true,
			responseTimeMs:25,
			freshness:'CURRENT',
		});
		expect(JSON.stringify(body)).not.toMatch(/"price"|quote data|private upstream diagnostic/i);
	});

	it('reports stale provider data distinctly',async()=>{
		vi.mocked(probeFreeMarketProviders).mockResolvedValue([
			{source:'Yahoo Finance',sampleSymbol:'SPX',status:'STALE',configured:true,available:true,responseTimeMs:80,lastSuccessfulUpdateAt:'2026-11-20T12:00:00.000Z',freshness:'STALE',feedType:'DELAYED',rateLimitStatus:'CLEAR',checkedAt:new Date().toISOString()},
		]);

		const response=await GET();
		const body=await response.json();

		expect(body.status).toBe('STALE');
		expect(body.providers[0]).toMatchObject({status:'STALE',available:true,freshness:'STALE'});
	});

	it('returns a bounded sanitized failure when provider probes time out',async()=>{
		vi.useFakeTimers();
		vi.mocked(probeFreeMarketProviders).mockReturnValue(new Promise(()=>{}));

		const pending=GET();
		await vi.advanceTimersByTimeAsync(10_000);
		const response=await pending;
		const body=await response.json();

		expect(response.status).toBe(503);
		expect(response.headers.get('Cache-Control')).toBe('no-store');
		expect(body).toMatchObject({status:'FAILING',providers:[]});
		expect(JSON.stringify(body)).not.toMatch(/secret|password|credential|diagnostic/i);
	});
});
