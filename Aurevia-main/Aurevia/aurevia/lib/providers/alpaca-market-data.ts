import type {LiveMarketAsset,MarketCandle,MarketQuote} from '@/lib/live-market';
import {MarketProviderHttpError,candlesFromRows,finiteNumber,requestMarketProviderJson} from './market-data-http';

type AlpacaOptions={apiKey:string;apiSecret:string;feed:'iex'|'sip';fetcher?:typeof fetch};

const stockIntervals:Record<string,string>={
	'1m':'1Min','5m':'5Min','15m':'15Min','30m':'30Min','1h':'1Hour','4h':'4Hour',
};

function isSupportedAsset(asset:LiveMarketAsset){
	if(asset.type==='STOCK')return /^[A-Z][A-Z0-9.-]{0,14}$/.test(asset.ticker);
	return asset.type==='CRYPTO'&&asset.currency==='USD'&&/^[A-Z0-9]{2,12}-USD$/.test(asset.ticker);
}

function alpacaSymbol(asset:LiveMarketAsset){
	if(!isSupportedAsset(asset))throw new Error('Alpaca does not support this instrument.');
	return asset.type==='CRYPTO'?asset.ticker.replace('-', '/'):asset.ticker;
}

function timestamp(value:unknown){
	if(typeof value!=='string')throw new MarketProviderHttpError('Alpaca',undefined,'INVALID_PROVIDER_RESPONSE');
	const parsed=Date.parse(value);
	if(!Number.isFinite(parsed)||parsed>Date.now()+5_000)throw new MarketProviderHttpError('Alpaca',undefined,'INVALID_PROVIDER_RESPONSE');
	return new Date(parsed).toISOString();
}

function quoteFromRow(asset:LiveMarketAsset,row:Record<string,unknown>,providerFeed:string,instrumentSymbol:unknown):MarketQuote{
	const expected=alpacaSymbol(asset);
	const received=typeof instrumentSymbol==='string'?instrumentSymbol.toUpperCase():'';
	const rowSymbol=typeof row.S==='string'?row.S.toUpperCase():received;
	if(received!==expected.toUpperCase()||rowSymbol!==expected.toUpperCase()){
		throw new MarketProviderHttpError('Alpaca',undefined,'INVALID_PROVIDER_RESPONSE');
	}
	const bid=finiteNumber(row.bp);
	const ask=finiteNumber(row.ap);
	if(bid===null||ask===null||bid<=0||ask<=0||ask<bid){
		throw new MarketProviderHttpError('Alpaca',undefined,'INVALID_PROVIDER_RESPONSE');
	}
	return {
		asset,price:(bid+ask)/2,bid,ask,providerFeed,
		change:0,changePercent:0,changeKnown:false,
		marketStatus:'UNKNOWN',previousClose:null,open:null,volume:finiteNumber(row.bv),
		dayLow:null,dayHigh:null,fiftyTwoWeekLow:null,fiftyTwoWeekHigh:null,
		updatedAt:timestamp(row.t),isStale:false,sparkline:[],source:'Alpaca',
	};
}

export class AlpacaMarketDataProvider{
	readonly name='Alpaca';
	constructor(private readonly options:AlpacaOptions){}

	private async request(url:string){
		return requestMarketProviderJson(this.name,url,this.options.fetcher,{
			'APCA-API-KEY-ID':this.options.apiKey,
			'APCA-API-SECRET-KEY':this.options.apiSecret,
		});
	}

	async getQuote(asset:LiveMarketAsset){
		const symbol=alpacaSymbol(asset);
		if(asset.type==='STOCK'){
			const url=new URL(`v2/stocks/${encodeURIComponent(symbol)}/quotes/latest`,'https://data.alpaca.markets/');
			url.searchParams.set('feed',this.options.feed);
			const data=await this.request(url.toString());
			if(!data.quote||typeof data.quote!=='object'||Array.isArray(data.quote)){
				throw new MarketProviderHttpError(this.name,undefined,'INVALID_PROVIDER_RESPONSE');
			}
			return quoteFromRow(asset,data.quote as Record<string,unknown>,this.options.feed.toUpperCase(),data.symbol);
		}
		const url=new URL('v1beta3/crypto/us/latest/quotes','https://data.alpaca.markets/');
		url.searchParams.set('symbols',symbol);
		const data=await this.request(url.toString());
		const quotes=data.quotes;
		const row=quotes&&typeof quotes==='object'&&!Array.isArray(quotes)
			?(quotes as Record<string,unknown>)[symbol]:(undefined);
		if(!row||typeof row!=='object'||Array.isArray(row)){
			throw new MarketProviderHttpError(this.name,undefined,'INVALID_PROVIDER_RESPONSE');
		}
		return quoteFromRow(asset,row as Record<string,unknown>,'US',symbol);
	}

	async getHistory(asset:LiveMarketAsset,from:string,to:string,interval:string):Promise<MarketCandle[]>{
		const timeframe=stockIntervals[interval];
		if(!timeframe)throw new Error('Alpaca does not support this candle interval.');
		const symbol=alpacaSymbol(asset);
		const crypto=asset.type==='CRYPTO';
		const url=crypto
			?new URL('v1beta3/crypto/us/bars','https://data.alpaca.markets/')
			:new URL(`v2/stocks/${encodeURIComponent(symbol)}/bars`,'https://data.alpaca.markets/');
		url.searchParams.set(crypto?'symbols':'timeframe',crypto?symbol:timeframe);
		if(crypto)url.searchParams.set('timeframe',timeframe);
		url.searchParams.set('start',from);
		url.searchParams.set('end',to);
		url.searchParams.set('limit','10000');
		url.searchParams.set('sort','asc');
		if(!crypto)url.searchParams.set('feed',this.options.feed);
		const data=await this.request(url.toString());
		const bars=Array.isArray(data.bars)?data.bars:
			data.bars&&typeof data.bars==='object'
				?(data.bars as Record<string,unknown>)[symbol]:(undefined);
		if(!Array.isArray(bars))throw new MarketProviderHttpError(this.name,undefined,'INVALID_PROVIDER_RESPONSE');
		const candles=candlesFromRows(bars,{time:'t',open:'o',high:'h',low:'l',close:'c',volume:'v'});
		if(candles.length!==bars.length)throw new MarketProviderHttpError(this.name,undefined,'INVALID_PROVIDER_RESPONSE');
		return candles;
	}
}
