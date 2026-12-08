import {describe,expect,it} from 'vitest';
import {mapExternalHomeMarketQuotes} from '@/components/HomeMarketData';

describe('homepage market quote source',()=>{
	it('maps only valid external provider quotes',()=>{
		const payload={quotes:[
			{asset:{id:'BTC',name:'Bitcoin'},price:92_500,changePercent:1.2,changeKnown:true,source:'Binance',updatedAt:new Date().toISOString(),isStale:false},
			{asset:{id:'AAPL',name:'Apple'},price:200,changePercent:0.5,source:'Aurevia Internal',updatedAt:new Date().toISOString(),isStale:false},
			{asset:{id:'ETH',name:'Ethereum'},price:0,changePercent:1,source:'CoinGecko',updatedAt:new Date().toISOString(),isStale:false},
		]};

		expect(mapExternalHomeMarketQuotes(payload)).toMatchObject([
			{id:'BTC',symbol:'BTC',price:92_500,quote:{source:'Binance',isStale:false}},
		]);
	});

	it('returns no market quote when the provider response is malformed or unavailable',()=>{
		expect(mapExternalHomeMarketQuotes(null)).toEqual([]);
		expect(mapExternalHomeMarketQuotes({quotes:[{error:'unavailable'}]})).toEqual([]);
	});

	it('marks delayed and old provider quotes without changing their prices',()=>{
		const now=Date.now();
		const [delayed,stale]=mapExternalHomeMarketQuotes({quotes:[
			{asset:{id:'BTC',name:'Bitcoin'},price:92_500,changePercent:1.2,source:'Binance',updatedAt:new Date(now-90_000).toISOString(),isStale:false},
			{asset:{id:'ETH',name:'Ethereum'},price:3_100,changePercent:-0.8,source:'CoinGecko',updatedAt:new Date(now-6*60_000).toISOString(),isStale:false},
		]});

		expect(delayed).toMatchObject({price:92_500,freshness:'delayed',quote:{isStale:false}});
		expect(stale).toMatchObject({price:3_100,freshness:'stale',quote:{isStale:true}});
	});
});
