import type {LiveMarketAsset,MarketQuote} from '@/lib/live-market';

type DemoInstrumentAsset={id:string;name:string;baseAsset:string;quoteAsset:string};

export function createDemoMarketAsset(asset:LiveMarketAsset|null|undefined,instrument:DemoInstrumentAsset):LiveMarketAsset{
	return asset??{
		id:instrument.id,ticker:instrument.baseAsset,name:instrument.name,
		type:'CRYPTO',currency:instrument.quoteAsset,
	};
}

export function createDemoMarketQuote(asset:LiveMarketAsset,price:number,now=Date.now()):MarketQuote{
	if(!Number.isFinite(price)||price<=0)throw new Error('MARKET_QUOTE_UNAVAILABLE');
	return {
		asset,price,bid:null,ask:null,change:0,changePercent:0,marketStatus:'UNKNOWN',
		previousClose:null,open:null,volume:null,dayLow:null,dayHigh:null,
		fiftyTwoWeekLow:null,fiftyTwoWeekHigh:null,updatedAt:new Date(now).toISOString(),
		isStale:false,sparkline:[],source:'Aurevia Internal',
	};
}
