import {afterEach,describe,expect,it,vi} from 'vitest';

const mocks=vi.hoisted(()=>({
	requireAdmin:vi.fn(),
	getMarketProviderReadiness:vi.fn(),
	getMarketHistoryWithFallback:vi.fn(),
	getInternalSimulationHealth:vi.fn(),
	getRecentMarketProviderAnomalies:vi.fn(),
	getTwelveDataStreamHealth:vi.fn(),
	probeFreeMarketProviders:vi.fn(),
}));

vi.mock('@/lib/auth',()=>({requireAdmin:mocks.requireAdmin}));
vi.mock('@/lib/config/env',()=>({getServerConfiguration:()=>({marketData:{}})}));
vi.mock('@/lib/market-data-service',()=>({
	getAdditionalMarketProviderKeys:vi.fn(()=>({})),
	getMarketHistoryWithFallback:mocks.getMarketHistoryWithFallback,
}));
vi.mock('@/lib/market-data/provider-manager',()=>({
	getMarketProviderReadiness:mocks.getMarketProviderReadiness,
	getRecentMarketProviderAnomalies:mocks.getRecentMarketProviderAnomalies,
}));
vi.mock('@/lib/market-data/twelve-data-stream',()=>({getTwelveDataStreamHealth:mocks.getTwelveDataStreamHealth}));
vi.mock('@/lib/free-market-quotes',()=>({probeFreeMarketProviders:mocks.probeFreeMarketProviders}));
vi.mock('@/lib/providers/simulation-health',()=>({getInternalSimulationHealth:mocks.getInternalSimulationHealth}));

import {GET} from '@/app/api/admin/providers/status/route';

afterEach(()=>vi.clearAllMocks());

describe('admin provider status route',()=>{
	it('reports actual feed, failover, rate-limit, and asset-class health without credentials',async()=>{
		mocks.requireAdmin.mockResolvedValue({id:'admin-1'});
		mocks.getInternalSimulationHealth.mockResolvedValue({checkedAt:new Date().toISOString()});
		mocks.getMarketProviderReadiness.mockResolvedValue([
			{id:'twelveData',name:'Twelve Data',configured:true,status:'ERROR',errorCode:'RATE_LIMITED',categories:['STOCK','FOREX','CRYPTO'],capabilities:[],responseTimeMs:100},
			{id:'massive',name:'Massive',configured:true,status:'ERROR',errorCode:'PLAN_OR_PRODUCT_ENTITLEMENT_REQUIRED',categories:['STOCK'],capabilities:[],responseTimeMs:200},
		]);
		mocks.getMarketHistoryWithFallback.mockResolvedValue({source:'Twelve Data',candles:[{}],isStale:false});
		mocks.getRecentMarketProviderAnomalies.mockReturnValue([]);
		mocks.getTwelveDataStreamHealth.mockReturnValue({
			status:'RECONNECTING',activeSubscriptions:0,reconnectAttempts:2,lastMessageAt:null,lastPriceAt:null,latencyMs:null,freshness:'UNKNOWN',
		});
		mocks.probeFreeMarketProviders.mockResolvedValue([
			{source:'Binance',sampleSymbol:'BTC/USDT',status:'HEALTHY',configured:true,available:true,responseTimeMs:25,lastSuccessfulUpdateAt:new Date().toISOString(),freshness:'CURRENT',feedType:'LIVE',rateLimitStatus:'CLEAR',checkedAt:new Date().toISOString()},
			{source:'Yahoo Finance',sampleSymbol:'SPX',status:'STALE',configured:true,available:true,responseTimeMs:50,lastSuccessfulUpdateAt:new Date(Date.now()-60*60_000).toISOString(),freshness:'STALE',feedType:'DELAYED',rateLimitStatus:'CLEAR',checkedAt:new Date().toISOString()},
		]);

		const response=await GET();
		const body=await response.json();

		expect(response.status).toBe(200);
		expect(body.marketData).toMatchObject({
			status:'CONNECTED',apiAuthenticationStatus:'RATE_LIMITED',failoverStatus:'ACTIVE',
			stream:{status:'RECONNECTING',activeSubscriptions:0,reconnectAttempts:2},
			assetClassCoverage:{
				CRYPTO:expect.arrayContaining([expect.objectContaining({provider:'Twelve Data',status:'ERROR'})]),
				STOCK:expect.arrayContaining([expect.objectContaining({provider:'Massive',status:'ERROR'})]),
				INDEX:expect.arrayContaining([expect.objectContaining({provider:'Yahoo Finance',status:'STALE'})]),
			},
		});
		expect(JSON.stringify(body)).not.toMatch(/api.?key|credential|secret/i);
	});
});
