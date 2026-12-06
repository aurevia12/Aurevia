import type {LiveMarketAsset,MarketQuote} from '@/lib/live-market';

export function createDemoMarketQuote(asset:LiveMarketAsset,price:number,now=Date.now()):MarketQuote{
	if(!Number.isFinite(price)||price<=0)throw new Error('MARKET_QUOTE_UNAVAILABLE');
	return {
		asset,price,bid:null,ask:null,change:0,changePercent:0,marketStatus:'UNKNOWN',
		previousClose:null,open:null,volume:null,dayLow:null,dayHigh:null,
		fiftyTwoWeekLow:null,fiftyTwoWeekHigh:null,updatedAt:new Date(now).toISOString(),
		isStale:false,sparkline:[],source:'Aurevia Internal',
	};
}
