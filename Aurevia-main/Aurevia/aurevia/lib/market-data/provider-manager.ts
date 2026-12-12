import Bottleneck from 'bottleneck';
import {createHash} from 'node:crypto';
import {LRUCache} from 'lru-cache';
import type {LiveMarketAsset,MarketCandle,MarketQuote,TimeframeId} from '@/lib/live-market';
import {TIMEFRAMES} from '@/lib/live-market';
import {TwelveDataMarketProvider} from '@/lib/providers/twelve-data-market-data';
import type {TwelveDataIndicator} from '@/lib/providers/twelve-data-market-data';
import {AlpacaMarketDataProvider} from '@/lib/providers/alpaca-market-data';
import {AlphaVantageMarketProvider,BinanceMarketProvider,FinancialModelingPrepMarketProvider,FinnhubMarketProvider,MassiveMarketProvider,TiingoMarketProvider,supportsBinanceHistoryAsset,supportsMassiveHistoryAsset} from '@/lib/providers/fallback-market-data';
import {MarketProviderHttpError} from '@/lib/providers/market-data-http';
import {aggregateChartCandles,chartIntervalSeconds,normalizeChartCandles} from '@/lib/chart-candles';
import {getLatestTwelveDataPrice} from '@/lib/market-data/twelve-data-stream';
import {getAlpacaStreamHealth,getLatestAlpacaPrice} from '@/lib/market-data/alpaca-stream';
import {getFreeMarketHistory,getFreeMarketTopOfBook,getMassiveProviderDiagnostic} from '@/lib/free-market-quotes';

export type MarketProviderKeys={
	binanceApiKey?:string;
	coingeckoApiKey?:string;
	coinMarketCapApiKey?:string;
	massiveApiKey?:string;
	massiveApiBaseUrl?:string;
	frankfurterApiUrl?:string;
	twelveDataApiKey:string;
	twelveDataBaseUrl:string;
	twelveDataWebSocketUrl?:string;
	productionLicenseConfirmed:boolean;
	finnhubApiKey?:string;
	tiingoApiKey?:string;
	alphaVantageApiKey?:string;
	fmpApiKey?:string;
	alpacaApiKey?:string;
	alpacaApiSecret?:string;
	alpacaDataFeed?:'iex'|'sip';
};

type ProviderId='massive'|'twelveData'|'alpaca'|'finnhub'|'tiingo'|'alphaVantage'|'fmp'|'binance'|'yahoo';
type ProviderState={
	fingerprint:string;
	status:'CONNECTED'|'STALE_DATA'|'ERROR';
	checkedAt:string;
	responseTimeMs:number;
	lastSuccessfulRequestAt?:string;
	lastDataAt?:string;
	failureUntil?:number;
	errorCode?:string;
	rateLimitErrors:number;
	providerErrors:number;
	httpStatus?:number;
};
let providerFailoverCount=0;
type CachedHistory={candles:MarketCandle[];source:string;exchange:string|null;freshUntil:number};
export type MarketHistoryRange={start:Date;end:Date;completedOnly?:boolean};
type ProviderAnomaly={
	kind:'QUOTE_DISCREPANCY'|'HISTORY_DISCREPANCY';
	symbol:string;
	timeframe?:TimeframeId;
	preferredSource:string;
	selectedSource:string;
	differencePercent:number;
	occurredAt:string;
};
type Adapter={
	id:ProviderId;
	name:string;
	key:string;
	baseUrl?:string;
	categories:readonly LiveMarketAsset['type'][];
	quoteCategories?:readonly LiveMarketAsset['type'][];
	supportsExchange?:boolean;
	dataExchange?:string;
	historyIntervals?:readonly string[];
	getQuote?:(asset:LiveMarketAsset)=>Promise<MarketQuote>;
	getHistory?:(asset:LiveMarketAsset,from:string,to:string,interval:string)=>Promise<MarketCandle[]>;
	search?:(query:string,limit:number)=>Promise<unknown[]>;
	getIndicator?:(symbol:string,indicator:TwelveDataIndicator,interval:string,outputsize:number)=>Promise<unknown>;
	getMarketState?:()=>Promise<unknown[]>;
	feed?:string;
};

const providerHealth=new LRUCache<ProviderId,ProviderState>({max:9,ttl:10*60_000});
const symbolFailures=new LRUCache<string,true>({max:2_000,ttl:10*60_000});
const staleQuoteCooldowns=new LRUCache<string,true>({max:500,ttl:30_000});
const quoteCache=new LRUCache<string,MarketQuote>({max:400,ttl:30_000});
const pendingQuoteRequests=new Map<string,Promise<MarketQuote>>();
const quoteObservations=new LRUCache<string,{price:number;source:string;updatedAt:string}>({max:400,ttl:5*60_000});
const providerAnomalies:ProviderAnomaly[]=[];
// Retain completed history between refreshes, while using shorter cache windows for
// short chart intervals. Concurrent requests are coalesced separately below.
const historyCache=new LRUCache<string,CachedHistory>({max:200,ttl:24*60*60_000});
const pendingHistoryRequests=new Map<string,Promise<CachedHistory>>();
const searchCache=new LRUCache<string,Promise<{results:unknown[];source:string}|null>>({max:100,ttl:60*60_000});
const indicatorCache=new LRUCache<string,Promise<unknown>>({max:200,ttl:5*60_000});
const marketStateCache=new LRUCache<string,Promise<unknown[]>>({max:1,ttl:60_000});
const maximumQuoteAgeMs=30_000;
const isolatedTwelveDataMock=(()=>{
	if(process.env.AUREVIA_E2E_TWELVE_DATA_MOCK!=='1'||!process.env.AUREVIA_E2E_DATABASE_URL)return false;
	try{
		const databaseUrl=new URL(process.env.AUREVIA_E2E_DATABASE_URL);
		const databaseName=decodeURIComponent(databaseUrl.pathname.replace(/^\/+/,''));
		return ['postgresql:','postgres:'].includes(databaseUrl.protocol)
			&&['localhost','127.0.0.1','::1'].includes(databaseUrl.hostname)
			&&/_e2e$/i.test(databaseName)
			&&process.env.TWELVE_DATA_API_KEY==='aurevia-e2e-only-not-a-real-key';
	}catch{return false}
})();

export function isIsolatedTwelveDataMockEnvironment(){
	return isolatedTwelveDataMock;
}
const limiters={
	alpaca:new Bottleneck({maxConcurrent:2,minTime:100,highWater:8,strategy:Bottleneck.strategy.OVERFLOW}),
	massive:new Bottleneck({maxConcurrent:1,minTime:1_000,highWater:8,strategy:Bottleneck.strategy.OVERFLOW}),
	twelveData:new Bottleneck({
		maxConcurrent:isolatedTwelveDataMock?20:1,
		minTime:isolatedTwelveDataMock?0:8_000,
		highWater:isolatedTwelveDataMock?100:8,
		strategy:Bottleneck.strategy.OVERFLOW,
	}),
	finnhub:new Bottleneck({maxConcurrent:1,minTime:1_000,highWater:8,strategy:Bottleneck.strategy.OVERFLOW}),
	tiingo:new Bottleneck({maxConcurrent:1,minTime:1_000,highWater:8,strategy:Bottleneck.strategy.OVERFLOW}),
	alphaVantage:new Bottleneck({maxConcurrent:1,minTime:12_000,highWater:4,strategy:Bottleneck.strategy.OVERFLOW}),
	fmp:new Bottleneck({maxConcurrent:1,minTime:1_000,highWater:8,strategy:Bottleneck.strategy.OVERFLOW}),
	binance:new Bottleneck({maxConcurrent:2,minTime:100,highWater:8,strategy:Bottleneck.strategy.OVERFLOW}),
	yahoo:new Bottleneck({maxConcurrent:2,minTime:250,highWater:8,strategy:Bottleneck.strategy.OVERFLOW}),
};

function fingerprint(key:string){return createHash('sha256').update(key).digest('hex')}

function isolatedMockQuote(asset:LiveMarketAsset):MarketQuote{
	const timestamp=new Date().toISOString();
	return {
		asset,price:100,bid:100,ask:100,change:1,changePercent:1.0101,
		changeKnown:true,marketStatus:'OPEN',previousClose:99,open:99,volume:1000,
		dayLow:98,dayHigh:101,fiftyTwoWeekLow:null,fiftyTwoWeekHigh:null,
		updatedAt:timestamp,isStale:false,sparkline:[99,99.5,100],source:'Twelve Data',
	};
}

function isolatedMockHistory(asset:LiveMarketAsset,from:string,to:string,interval:string):MarketCandle[]{
	const start=Math.max(Date.parse(from)||0,Date.now()-24*60*60_000);
	const end=Math.max(start,Date.parse(to)||Date.now());
	const seconds=Math.max(60,chartIntervalSeconds(interval));
	const candles:MarketCandle[]=[];
	for(let timestamp=start;timestamp<=end&&candles.length<5000;timestamp+=seconds*1000){
		candles.push({time:Math.floor(timestamp/1000),open:99,high:101,low:98,close:100,volume:1000});
	}
	if(!candles.length)candles.push({time:Math.floor(Date.now()/1000),open:99,high:101,low:98,close:100,volume:1000});
	return normalizeChartCandles(candles);
}

// Adapter order is the failover priority; each successful response remains a single-provider dataset.
function adapters(keys:MarketProviderKeys):Adapter[]{
	return [
		...(keys.massiveApiKey?[{
			id:'massive' as const,name:'Massive',key:keys.massiveApiKey,baseUrl:keys.massiveApiBaseUrl,
			categories:['INDEX','STOCK','FOREX','CRYPTO'] as const,
			quoteCategories:['STOCK'] as const,
			historyIntervals:['1m','3m','5m','15m','30m','1h','4h','1d','1wk','1mo'],
			getQuote:async(asset:LiveMarketAsset)=>{
				const book=await getFreeMarketTopOfBook(asset,{
					massiveApiKey:keys.massiveApiKey,massiveApiBaseUrl:keys.massiveApiBaseUrl,
				});
				if(!book){
					const diagnostic=getMassiveProviderDiagnostic(keys.massiveApiKey!,keys.massiveApiBaseUrl);
					throw new MarketProviderHttpError('Massive',diagnostic.httpStatus??undefined,diagnostic.errorCode??'PROVIDER_REJECTED');
				}
				return {
					asset,price:(book.bid+book.ask)/2,bid:book.bid,ask:book.ask,change:0,changePercent:0,
					changeKnown:false,marketStatus:'UNKNOWN',previousClose:null,open:null,volume:null,dayLow:null,dayHigh:null,
					fiftyTwoWeekLow:null,fiftyTwoWeekHigh:null,updatedAt:book.updatedAt,isStale:book.isStale,
					sparkline:[],source:'Massive',
				} satisfies MarketQuote;
			},
			getHistory:(asset:LiveMarketAsset,from:string,to:string,interval:string)=>
				new MassiveMarketProvider({apiKey:keys.massiveApiKey!,baseUrl:keys.massiveApiBaseUrl}).getHistory(asset,from,to,interval),
		}]:[]),
		...(keys.alpacaApiKey&&keys.alpacaApiSecret?[{
			id:'alpaca' as const,name:'Alpaca',key:`${keys.alpacaApiKey}:${keys.alpacaApiSecret}:${keys.alpacaDataFeed??'iex'}`,
			categories:['STOCK','CRYPTO'] as const,feed:(keys.alpacaDataFeed??'iex').toUpperCase(),
			historyIntervals:['1m','5m','15m','30m','1h'],
			getQuote:(asset:LiveMarketAsset)=>new AlpacaMarketDataProvider({
				apiKey:keys.alpacaApiKey!,apiSecret:keys.alpacaApiSecret!,feed:keys.alpacaDataFeed??'iex',
			}).getQuote(asset),
			getHistory:(asset:LiveMarketAsset,from:string,to:string,interval:string)=>new AlpacaMarketDataProvider({
				apiKey:keys.alpacaApiKey!,apiSecret:keys.alpacaApiSecret!,feed:keys.alpacaDataFeed??'iex',
			}).getHistory(asset,from,to,interval),
		}]:[]),
		...(keys.twelveDataApiKey?[{
			id:'twelveData' as const,name:'Twelve Data',key:keys.twelveDataApiKey,baseUrl:keys.twelveDataBaseUrl,
			categories:['STOCK','FOREX','CRYPTO'] as const,supportsExchange:true,historyIntervals:['1m','5m','15m','30m','1h','1wk','1mo','1d'],
			getQuote:(asset:LiveMarketAsset)=>isolatedTwelveDataMock?Promise.resolve(isolatedMockQuote(asset)):provider().getQuote(asset),
			getHistory:(asset:LiveMarketAsset,from:string,to:string,interval:string)=>isolatedTwelveDataMock?Promise.resolve(isolatedMockHistory(asset,from,to,interval)):provider().getHistory(asset,from,to,interval),
			search:(query:string,limit:number)=>isolatedTwelveDataMock?Promise.resolve([{symbol:'AAPL',name:'Apple Inc.',exchange:'NASDAQ',type:'Common Stock',country:'United States'}]):provider().search(query,limit),
			getIndicator:(symbol:string,indicator:TwelveDataIndicator,interval:string,outputsize:number)=>isolatedTwelveDataMock?Promise.resolve({values:[]}):provider().getIndicator(symbol,indicator,interval,outputsize),
			getMarketState:()=>isolatedTwelveDataMock?Promise.resolve([{exchange:'NASDAQ',market_state:'open'}]):provider().getMarketState(),
		}]:[]),
		...(keys.finnhubApiKey?[{
			id:'finnhub' as const,name:'Finnhub',key:keys.finnhubApiKey,categories:['STOCK'] as const,
			historyIntervals:['1m','5m','15m','30m','1h','1wk','1mo','1d'],
			getQuote:(asset:LiveMarketAsset)=>new FinnhubMarketProvider({apiKey:keys.finnhubApiKey!}).getQuote(asset),
			getHistory:(asset:LiveMarketAsset,from:string,to:string,interval:string)=>new FinnhubMarketProvider({apiKey:keys.finnhubApiKey!}).getHistory(asset,from,to,interval),
		}]:[]),
		...(keys.tiingoApiKey?[{
			id:'tiingo' as const,name:'Tiingo',key:keys.tiingoApiKey,categories:['STOCK'] as const,feed:'IEX',
			getQuote:(asset:LiveMarketAsset)=>new TiingoMarketProvider({apiKey:keys.tiingoApiKey!}).getQuote(asset),
		}]:[]),
		...(keys.alphaVantageApiKey?[{
			id:'alphaVantage' as const,name:'Alpha Vantage',key:keys.alphaVantageApiKey,categories:['STOCK','FOREX','CRYPTO'] as const,
			quoteCategories:['STOCK'] as const,
			historyIntervals:['1m','5m','15m','30m','1h','1wk','1mo','1d'],
			getQuote:(asset:LiveMarketAsset)=>new AlphaVantageMarketProvider({apiKey:keys.alphaVantageApiKey!}).getQuote(asset),
			getHistory:(asset:LiveMarketAsset,from:string,to:string,interval:string)=>new AlphaVantageMarketProvider({apiKey:keys.alphaVantageApiKey!}).getHistory(asset,from,to,interval),
		}]:[]),
		...(keys.fmpApiKey?[{
			id:'fmp' as const,name:'Financial Modeling Prep',key:keys.fmpApiKey,categories:['STOCK','INDEX'] as const,
			historyIntervals:['1m','5m','15m','30m','1h','1d'],
			getHistory:(asset:LiveMarketAsset,from:string,to:string,interval:string)=>new FinancialModelingPrepMarketProvider({apiKey:keys.fmpApiKey!}).getHistory(asset,from,to,interval),
			search:(query:string,limit:number)=>new FinancialModelingPrepMarketProvider({apiKey:keys.fmpApiKey!}).search(query,limit),
		}]:[]),
		{
			id:'binance' as const,name:'Binance',key:keys.binanceApiKey||'public',categories:['CRYPTO'] as const,
			dataExchange:'BINANCE',
			historyIntervals:['1m','3m','5m','15m','30m','1h','4h','1d','1wk','1mo'],
			getHistory:(asset:LiveMarketAsset,from:string,to:string,interval:string)=>new BinanceMarketProvider({apiKey:keys.binanceApiKey||''}).getHistory(asset,from,to,interval),
		},
		{
			id:'yahoo',name:'Yahoo Finance',key:'public',categories:['INDEX','STOCK','FOREX','CRYPTO'],
			dataExchange:'PROVIDER_DEFAULT',
			historyIntervals:['1d'],
			getHistory:async(asset:LiveMarketAsset,from:string,to:string)=>{
				const days=(Date.parse(to)-Date.parse(from))/86_400_000;
				const range=days<=2?'1d':days<=7?'5d':days<=35?'1mo':days<=100?'3mo':days<=400?'1y':'5y';
				return getFreeMarketHistory(asset.ticker,range);
			},
		},
	];
	function provider(){
		return new TwelveDataMarketProvider({apiKey:keys.twelveDataApiKey,baseUrl:keys.twelveDataBaseUrl});
	}
}

function recordFailure(adapter:Adapter,error:unknown,responseTimeMs:number){
	const now=Date.now();
	const errorCode=providerErrorCode(error);
	const current=providerHealth.get(adapter.id);
	const sameCredential=current?.fingerprint===fingerprint(adapter.key);
	const providerUnavailable=['AUTHENTICATION_FAILED','CREDENTIAL_REJECTED','SUBSCRIPTION_RESTRICTED','PLAN_OR_PRODUCT_ENTITLEMENT_REQUIRED','DATA_ENTITLEMENT_RESTRICTED','EXCHANGE_AGREEMENT_REQUIRED','ACCESS_FORBIDDEN_UNSPECIFIED','RATE_LIMITED','NETWORK_OR_TIMEOUT','PROVIDER_SERVER_ERROR','INVALID_PROVIDER_RESPONSE','PROVIDER_REJECTED'].includes(errorCode);
	const retryAfter=(error instanceof Error&&'retryAfterMs'in error&&typeof error.retryAfterMs==='number')
		?error.retryAfterMs:undefined;
	const rateLimitErrors=(sameCredential?current.rateLimitErrors:0)+(errorCode==='RATE_LIMITED'?1:0);
	const rateLimitCooldown=Math.min(60_000*2**Math.min(rateLimitErrors-1,4),15*60_000);
	const cooldown=errorCode==='RATE_LIMITED'?Math.max(retryAfter??0,rateLimitCooldown):30_000;
	providerHealth.set(adapter.id,{
		fingerprint:fingerprint(adapter.key),status:'ERROR',checkedAt:new Date(now).toISOString(),
		responseTimeMs,
		...(sameCredential&&current.lastSuccessfulRequestAt?{lastSuccessfulRequestAt:current.lastSuccessfulRequestAt}:{}),
		...(sameCredential&&current.lastDataAt?{lastDataAt:current.lastDataAt}:{}),
		...(providerUnavailable?{failureUntil:now+cooldown}:{}),errorCode,
		...(error&&typeof error==='object'&&'status'in error&&typeof error.status==='number'?{httpStatus:error.status}:{}),
		rateLimitErrors,
		providerErrors:(sameCredential?current.providerErrors:0)+1,
	});
}

function recordSuccess(adapter:Adapter,result:unknown,responseTimeMs:number){
	const now=new Date().toISOString();
	const current=providerHealth.get(adapter.id);
	const sameCredential=current?.fingerprint===fingerprint(adapter.key);
	const dataAt=result&&typeof result==='object'&&'updatedAt'in result&&typeof result.updatedAt==='string'
		?result.updatedAt
		:Array.isArray(result)&&result.length>0&&typeof result[result.length-1]?.time==='number'
			?new Date(result[result.length-1].time*1_000).toISOString()
			:undefined;
	const dataAge=dataAt?Date.now()-Date.parse(dataAt):undefined;
	const staleQuote=Boolean(result&&typeof result==='object'&&'asset'in result&&dataAge!==undefined&&dataAge>5*60_000);
	providerHealth.set(adapter.id,{
		fingerprint:fingerprint(adapter.key),status:staleQuote?'STALE_DATA':'CONNECTED',checkedAt:now,lastSuccessfulRequestAt:now,
		responseTimeMs,
		...(dataAt?{lastDataAt:dataAt}:sameCredential&&current.lastDataAt?{lastDataAt:current.lastDataAt}:{}),
		rateLimitErrors:sameCredential?current.rateLimitErrors:0,
		providerErrors:sameCredential?current.providerErrors:0,
	});
}

function isCircuitOpen(adapter:Adapter){
	const current=providerHealth.get(adapter.id);
	if(!current||current.fingerprint!==fingerprint(adapter.key)||current.status!=='ERROR')return false;
	return (current.failureUntil??0)>Date.now();
}

function symbolFailureKey(adapter:Adapter,operation:'quote'|'history',asset:LiveMarketAsset){
	return `${adapter.id}:${fingerprint(adapter.key)}:${operation}:${asset.exchange??'DEFAULT'}:${asset.ticker}:${asset.id}`;
}

function isValidQuote(quote:MarketQuote,asset:LiveMarketAsset){
	const timestamp=Date.parse(quote.updatedAt);
	return quote.asset.id===asset.id&&Number.isFinite(quote.price)&&quote.price>0&&
		Number.isFinite(quote.change)&&Number.isFinite(quote.changePercent)&&Number.isFinite(timestamp)&&
		timestamp<=Date.now()+5_000&&typeof quote.source==='string'&&quote.source.length>0;
}

function isFreshQuote(quote:MarketQuote,asset:LiveMarketAsset){
	const age=Date.now()-Date.parse(quote.updatedAt);
	return isValidQuote(quote,asset)&&age>=-5_000&&age<=maximumQuoteAgeMs;
}

function hasValidTopOfBook(quote:MarketQuote){
	return typeof quote.bid==='number'&&Number.isFinite(quote.bid)&&quote.bid>0&&
		typeof quote.ask==='number'&&Number.isFinite(quote.ask)&&quote.ask>=quote.bid;
}

function recordQuoteObservation(asset:LiveMarketAsset,quote:MarketQuote){
	const key=`${asset.exchange??'DEFAULT'}:${asset.ticker}:${asset.id}`;
	const previous=quoteObservations.get(key);
	const previousAge=previous?Date.now()-Date.parse(previous.updatedAt):Infinity;
	if(previous&&previous.source!==quote.source&&previousAge<=5*60_000){
		const difference=Math.abs(quote.price-previous.price)/Math.max(quote.price,previous.price);
		if(difference>0.01){
			recordProviderAnomaly({
				kind:'QUOTE_DISCREPANCY',symbol:asset.id,preferredSource:previous.source,
				selectedSource:quote.source,differencePercent:difference*100,occurredAt:new Date().toISOString(),
			});
			console.warn('[market-data] Material provider quote discrepancy.',{
				symbol:asset.id,preferredSource:previous.source,selectedSource:quote.source,
				differencePercent:Number((difference*100).toFixed(2)),
			});
		}
	}
	quoteObservations.set(key,{price:quote.price,source:quote.source,updatedAt:quote.updatedAt});
}

function recordHistoryDiscrepancy(asset:LiveMarketAsset,timeframe:TimeframeId,previous:CachedHistory,next:CachedHistory){
	if(previous.source===next.source)return;
	const priorByTime=new Map(previous.candles.map(candle=>[candle.time,candle.close]));
	const differences=next.candles.flatMap(candle=>{
		const prior=priorByTime.get(candle.time);
		return prior===undefined?[]:[Math.abs(candle.close-prior)/Math.max(candle.close,prior)];
	});
	const material=differences.filter(difference=>difference>0.01);
	if(material.length){
		recordProviderAnomaly({
			kind:'HISTORY_DISCREPANCY',symbol:asset.id,timeframe,
			preferredSource:previous.source,selectedSource:next.source,
			differencePercent:Math.max(...material)*100,occurredAt:new Date().toISOString(),
		});
		console.warn('[market-data] Material historical-provider discrepancy.',{
			symbol:asset.id,timeframe,preferredSource:previous.source,selectedSource:next.source,
			overlappingCandles:differences.length,materialDifferences:material.length,
			maxDifferencePercent:Number((Math.max(...material)*100).toFixed(2)),
		});
	}
}

function recordProviderAnomaly(anomaly:ProviderAnomaly){
	providerAnomalies.push(anomaly);
	if(providerAnomalies.length>50)providerAnomalies.splice(0,providerAnomalies.length-50);
}

export function getRecentMarketProviderAnomalies(){
	const cutoff=Date.now()-24*60*60_000;
	return providerAnomalies.filter(anomaly=>Date.parse(anomaly.occurredAt)>=cutoff);
}

export function getMarketProviderFailoverCount(){
	return providerFailoverCount;
}

function isSymbolCircuitOpen(adapter:Adapter,operation:'quote'|'history',asset:LiveMarketAsset){
	return symbolFailures.has(symbolFailureKey(adapter,operation,asset));
}

function isSymbolSpecificFailure(error:unknown){
	const code=providerErrorCode(error);
	const status=error&&typeof error==='object'&&'status'in error&&typeof error.status==='number'
		?error.status:undefined;
	return code==='INVALID_PROVIDER_RESPONSE'||code==='PROVIDER_REJECTED'||code==='NO_HISTORICAL_DATA'||status===400||status===404;
}

class ProviderCircuitOpenError extends Error{
	readonly code='CIRCUIT_OPEN';
	constructor(){super('Market provider circuit is open.')}
}

class SymbolCircuitOpenError extends Error{
	readonly code='SYMBOL_CIRCUIT_OPEN';
	constructor(){super('Market provider symbol is temporarily unavailable.')}
}

async function attempt<T>(
	adapter:Adapter,
	operation:()=>Promise<T>,
	priority=5,
	shouldSkip?:()=>boolean,
):Promise<T>{
	const startedAt=performance.now();
	let operationStarted=false;
	try{
		const result=await limiters[adapter.id].schedule({priority},()=>{
			if(isCircuitOpen(adapter))throw new ProviderCircuitOpenError();
			if(shouldSkip?.())throw new SymbolCircuitOpenError();
			operationStarted=true;
			return operation().then(result=>{
				recordSuccess(adapter,result,Math.max(0,Math.round(performance.now()-startedAt)));
				return result;
			},error=>{
				recordFailure(adapter,error,Math.max(0,Math.round(performance.now()-startedAt)));
				throw error;
			});
		});
		return result;
	}catch(error){
		if(error instanceof ProviderCircuitOpenError||error instanceof SymbolCircuitOpenError)throw error;
		if(!operationStarted)recordFailure(adapter,error,Math.max(0,Math.round(performance.now()-startedAt)));
		throw error;
	}
}

export async function getConfiguredMarketQuote(
	asset:LiveMarketAsset,keys:MarketProviderKeys,options:{requireExecutable?:boolean}={},
):Promise<MarketQuote|null>{
	const candidates=adapters(keys).filter(adapter=>
		(adapter.id!=='twelveData'||process.env.NODE_ENV!=='production'||keys.productionLicenseConfirmed)&&
		(!asset.exchange||adapter.supportsExchange)&&
		!(options.requireExecutable&&asset.type==='STOCK'&&adapter.feed==='IEX')&&
		!(options.requireExecutable&&adapter.id==='alpaca'&&asset.type==='STOCK'&&(keys.alpacaDataFeed??'iex')!=='sip')&&
		(adapter.quoteCategories??adapter.categories).includes(asset.type)&&adapter.getQuote,
	).sort((left,right)=>{
		const priority:ProviderId[]=asset.type==='STOCK'
			?['alpaca','twelveData','finnhub','tiingo','alphaVantage','massive','binance','yahoo','fmp']
			:['twelveData','alpaca','finnhub','alphaVantage','massive','binance','yahoo','tiingo','fmp'];
		return priority.indexOf(left.id)-priority.indexOf(right.id);
	});
	if(!candidates.length)return null;
	if(keys.alpacaApiKey&&keys.alpacaApiSecret){
		const tick=getLatestAlpacaPrice(asset);
		if(tick&&(!options.requireExecutable||tick.bid>0&&tick.ask>=tick.bid&&
			(asset.type!=='STOCK'||tick.feed==='sip'))){
			const quote:MarketQuote={
				asset,price:tick.price,bid:tick.bid,ask:tick.ask,
				providerFeed:tick.feed==='crypto'?'US':tick.feed.toUpperCase(),
				change:0,changePercent:0,changeKnown:false,
				marketStatus:'UNKNOWN',previousClose:null,open:null,volume:null,dayLow:null,dayHigh:null,
				fiftyTwoWeekLow:null,fiftyTwoWeekHigh:null,updatedAt:tick.updatedAt,isStale:false,
				sparkline:[],source:tick.source,
			};
			recordQuoteObservation(asset,quote);
			return quote;
		}
	}
	if(keys.twelveDataApiKey&&(process.env.NODE_ENV!=='production'||keys.productionLicenseConfirmed)){
		const tick=getLatestTwelveDataPrice(asset);
		if(tick&&Date.now()-Date.parse(tick.updatedAt)<=maximumQuoteAgeMs&&(!options.requireExecutable||
			typeof tick.bid==='number'&&tick.bid>0&&typeof tick.ask==='number'&&tick.ask>=tick.bid)){
			const quote:MarketQuote={
			asset,price:tick.price,bid:tick.bid,ask:tick.ask,change:0,changePercent:0,changeKnown:false,
			marketStatus:'UNKNOWN',previousClose:null,open:null,volume:tick.volume,dayLow:null,dayHigh:null,
			fiftyTwoWeekLow:null,fiftyTwoWeekHigh:null,updatedAt:tick.updatedAt,isStale:false,
			sparkline:[],source:tick.source,
			};
			recordQuoteObservation(asset,quote);
			return quote;
		}
	}
	let staleQuote:MarketQuote|null=null;
	const retainStale=(quote:MarketQuote)=>{
		if(isValidQuote(quote,asset)&&(!staleQuote||Date.parse(quote.updatedAt)>Date.parse(staleQuote.updatedAt))){
			staleQuote={...quote,isStale:true,staleReason:'Provider quote is older than thirty seconds.'};
		}
	};
	const requestFrom=(adapter:Adapter):Promise<MarketQuote>=>{
		if(isCircuitOpen(adapter)||isSymbolCircuitOpen(adapter,'quote',asset)||
			staleQuoteCooldowns.has(symbolFailureKey(adapter,'quote',asset))){
			return Promise.reject(new Error('PROVIDER_CIRCUIT_OPEN'));
		}
		const cacheKey=`${adapter.id}:${fingerprint(adapter.key)}:${asset.exchange??'DEFAULT'}:${asset.ticker}:${asset.id}`;
		const cached=quoteCache.get(cacheKey);
		if(cached){
			if(isFreshQuote(cached,asset)&&(!options.requireExecutable||hasValidTopOfBook(cached))){
				recordQuoteObservation(asset,cached);
				return Promise.resolve(cached);
			}
			if(isFreshQuote(cached,asset)&&options.requireExecutable&&!hasValidTopOfBook(cached)){
				return Promise.reject(new Error('INVALID_EXECUTION_QUOTE'));
			}
			retainStale(cached);
		}
		const pending=pendingQuoteRequests.get(cacheKey);
		if(pending)return pending.then(quote=>{
			if(options.requireExecutable&&!hasValidTopOfBook(quote))throw new Error('INVALID_EXECUTION_QUOTE');
			return quote;
		});
		const request=attempt(adapter,async()=>{
			const quote=await adapter.getQuote!(asset);
			if(!isValidQuote(quote,asset)||options.requireExecutable&&!hasValidTopOfBook(quote)){
				throw new Error('INVALID_PROVIDER_RESPONSE');
			}
			return quote;
		},5,()=>isSymbolCircuitOpen(adapter,'quote',asset)).then(quote=>{
			quoteCache.set(cacheKey,quote);
			recordQuoteObservation(asset,quote);
			return quote;
		}).catch(error=>{
			if(errorCode(error)!=='CIRCUIT_OPEN'&&errorCode(error)!=='SYMBOL_CIRCUIT_OPEN'){
				if(isSymbolSpecificFailure(error))symbolFailures.set(symbolFailureKey(adapter,'quote',asset),true);
				logProviderFailure(adapter,asset.id,error);
			}
			throw error;
		}).finally(()=>{
			if(pendingQuoteRequests.get(cacheKey)===request)pendingQuoteRequests.delete(cacheKey);
		});
		pendingQuoteRequests.set(cacheKey,request);
		return request;
	};
	return new Promise(resolve=>{
		let nextIndex=0;
		let failures=0;
		let completed=false;
		let failoverTimer:ReturnType<typeof setTimeout>|undefined;
		const finish=(quote:MarketQuote|null)=>{
			if(completed)return;
			completed=true;
			if(failoverTimer!==undefined)clearTimeout(failoverTimer);
			resolve(quote);
		};
		const startNext=()=>{
			if(completed)return;
			if(failoverTimer!==undefined){
				clearTimeout(failoverTimer);
				failoverTimer=undefined;
			}
			if(nextIndex>=candidates.length){
				if(failures>=candidates.length)finish(staleQuote);
				return;
			}
			const selectedIndex=nextIndex;
			const adapter=candidates[nextIndex++];
			void requestFrom(adapter).then(quote=>{
				if(isFreshQuote(quote,asset)){
					if(selectedIndex>0)providerFailoverCount++;
					finish(quote);
					return;
				}
				retainStale(quote);
				staleQuoteCooldowns.set(symbolFailureKey(adapter,'quote',asset),true);
				failures++;
				startNext();
			},()=>{
				failures++;
				startNext();
			});
			if(nextIndex<candidates.length){
				failoverTimer=setTimeout(startNext,250);
			}
		};
		startNext();
	});
}

export async function getConfiguredMarketHistory(
	asset:LiveMarketAsset,timeframe:TimeframeId,keys:MarketProviderKeys,range?:MarketHistoryRange,
):Promise<{candles:MarketCandle[];source:string;exchange:string|null;isStale:boolean;staleReason?:string}|null>{
	const selection=TIMEFRAMES.find(item=>item.id===timeframe)??TIMEFRAMES[0];
	const end=range?.end??new Date();
	const daysByRange:Record<string,number>={'1d':1,'5d':5,'1mo':31,'3mo':92,'1y':366,'5y':1827};
	const start=range?.start??(selection.range==='ytd'
		?new Date(Date.UTC(end.getUTCFullYear(),0,1))
		:new Date(end.getTime()-(daysByRange[selection.range]??1)*86_400_000));
	if(!Number.isFinite(start.getTime())||!Number.isFinite(end.getTime())||start>=end||end.getTime()>Date.now()+5_000)return null;
	const candidates=adapters(keys).filter(adapter=>
		adapter.getHistory&&adapter.categories.includes(asset.type)&&(!asset.exchange||adapter.supportsExchange)&&
		(adapter.id!=='binance'||supportsBinanceHistoryAsset(asset))&&
		(adapter.id!=='massive'||supportsMassiveHistoryAsset(asset))&&
		(adapter.id!=='twelveData'||process.env.NODE_ENV!=='production'||keys.productionLicenseConfirmed),
	).sort((left,right)=>{
		const priority:ProviderId[]=['twelveData','alpaca','finnhub','fmp','alphaVantage','massive','binance','yahoo'];
		return priority.indexOf(left.id)-priority.indexOf(right.id);
	});
	const providerScope=candidates.map(adapter=>`${adapter.id}:${fingerprint(adapter.key)}`).join(',');
	const rangeKey=range
		?`${start.toISOString()}:${end.toISOString()}:${range.completedOnly?'completed':'all'}`
		:selection.range;
	const cacheKey=`${providerScope}:${asset.exchange??'DEFAULT'}:${asset.ticker}:${asset.id}:${timeframe}:${selection.interval}:${rangeKey}`;
	const cached=historyCache.get(cacheKey);
	if(cached&&cached.freshUntil>Date.now()){
		return {candles:cached.candles,source:cached.source,exchange:cached.exchange,isStale:false};
	}
	const pending=pendingHistoryRequests.get(cacheKey);
	if(pending){
		try{
			const result=await pending;
			return {candles:result.candles,source:result.source,exchange:result.exchange,isStale:false};
		}catch{
			return cached?{
				candles:cached.candles,source:cached.source,exchange:cached.exchange,isStale:true,
				staleReason:'All configured historical-data providers failed; showing the last known dataset.',
			}:null;
		}
	}
	const request=(async():Promise<CachedHistory>=>{
		for(const adapter of candidates){
			const intervals=adapter.historyIntervals;
			const sourceInterval=selection.interval==='3m'&&intervals&&!intervals.includes('3m')&&intervals.includes('1m')?'1m':
				selection.interval==='4h'&&intervals&&!intervals.includes('4h')&&intervals.includes('1h')?'1h':
				(['1wk','1mo'].includes(selection.interval)&&intervals&&!intervals.includes(selection.interval)&&intervals.includes('1d')
					?'1d':selection.interval);
			const supported=!intervals||intervals.includes(sourceInterval);
			if(!supported)continue;
			if(isCircuitOpen(adapter)||isSymbolCircuitOpen(adapter,'history',asset))continue;
			try{
				const candles=await attempt(adapter,async()=>{
					const raw=await adapter.getHistory!(asset,start.toISOString(),end.toISOString(),sourceInterval);
					const normalized=normalizeChartCandles(raw);
					if(!raw.length||normalized.length!==raw.length)throw new Error('NO_HISTORICAL_DATA');
					const intervalMs=chartIntervalSeconds(sourceInterval)*1_000;
					const eligible=normalized.filter(candle=>{
						const openedAt=candle.time*1_000;
						return openedAt>=start.getTime()&&openedAt<end.getTime()&&
							(!range?.completedOnly||openedAt+intervalMs<=Math.min(end.getTime(),Date.now()));
					});
					if(!eligible.length)throw new Error('NO_HISTORICAL_DATA');
					if(sourceInterval==='1m'&&selection.interval==='3m')return aggregateChartCandles(eligible,'3m');
					if(sourceInterval==='1h'&&selection.interval==='4h')return aggregateChartCandles(eligible,'4h');
					if(sourceInterval==='1d'&&['1wk','1mo'].includes(selection.interval)){
						return aggregateChartCandles(eligible,selection.interval as '1wk'|'1mo');
					}
					return eligible;
				},0,()=>isSymbolCircuitOpen(adapter,'history',asset));
				if(!candles.length)throw new Error('NO_HISTORICAL_DATA');
				const historyTtlMs=Math.min(5*60_000,Math.max(15_000,chartIntervalSeconds(selection.interval)*1_000/4));
				const result={
					candles,source:adapter.name,
					exchange:asset.exchange??adapter.dataExchange??'PROVIDER_DEFAULT',
					freshUntil:Date.now()+historyTtlMs,
				};
				if(cached)recordHistoryDiscrepancy(asset,timeframe,cached,result);
				historyCache.set(cacheKey,result);
				return result;
			}catch(error){
				if(errorCode(error)==='CIRCUIT_OPEN'||errorCode(error)==='SYMBOL_CIRCUIT_OPEN')continue;
				if(isSymbolSpecificFailure(error))symbolFailures.set(symbolFailureKey(adapter,'history',asset),true);
				logProviderFailure(adapter,asset.id,error);
			}
		}
		throw new Error('NO_HISTORICAL_DATA');
	})();
	pendingHistoryRequests.set(cacheKey,request);
	try{
		const result=await request;
		return {candles:result.candles,source:result.source,exchange:result.exchange,isStale:false};
	}catch{
		if(!cached)return null;
		return {
			candles:cached.candles,source:cached.source,exchange:cached.exchange,isStale:true,
			staleReason:'All configured historical-data providers failed; showing the last known dataset.',
		};
	}finally{
		if(pendingHistoryRequests.get(cacheKey)===request)pendingHistoryRequests.delete(cacheKey);
	}
}

function providerErrorCode(error:unknown){
	return error&&typeof error==='object'&&'code'in error&&typeof (error as MarketProviderHttpError).code==='string'
		?(error as MarketProviderHttpError).code:
		error instanceof Error&&error.message==='NO_HISTORICAL_DATA'?'NO_HISTORICAL_DATA':
		error&&typeof error==='object'&&'name'in error&&(error as {name?:unknown}).name==='BottleneckError'?'QUEUE_FULL':'INVALID_PROVIDER_RESPONSE';
}

function logProviderFailure(adapter:Adapter,symbol:string,error:unknown){
	const errorCode=providerErrorCode(error);
	if(errorCode!=='QUEUE_FULL'&&errorCode!=='NO_HISTORICAL_DATA'){
		const httpStatus=error&&typeof error==='object'&&'status'in error&&typeof error.status==='number'
			?error.status:undefined;
		console.warn('[market-data] Provider request failed.',{
			provider:adapter.name,symbol,errorCode,...(httpStatus===undefined?{}:{httpStatus}),
		});
	}
}

function errorCode(error:unknown){
	return providerErrorCode(error);
}

function getTwelveDataAdapter(keys:MarketProviderKeys){
	if(process.env.NODE_ENV==='production'&&!keys.productionLicenseConfirmed)return null;
	return adapters(keys).find(adapter=>adapter.id==='twelveData')??null;
}

export async function getConfiguredMarketSearch(query:string,limit:number,keys:MarketProviderKeys){
	const candidates=[
		getTwelveDataAdapter(keys),
		adapters(keys).find(adapter=>adapter.id==='fmp')??null,
	].filter((adapter):adapter is Adapter=>Boolean(adapter?.search));
	if(!candidates.length)return null;
	const cacheKey=`${candidates.map(adapter=>fingerprint(adapter.key)).join(',')}:${query.toLowerCase()}:${limit}`;
	const cached=searchCache.get(cacheKey);
	if(cached)return cached;
	const pending=(async()=>{
		for(const adapter of candidates){
			try{
				const results=await attempt(adapter,()=>adapter.search!(query,limit));
				if(results.length)return {results,source:adapter.name};
			}catch(error){
				logProviderFailure(adapter,'REFERENCE_SEARCH',error);
			}
		}
		return null;
	})();
	searchCache.set(cacheKey,pending);
	const result=await pending;
	if(!result)searchCache.delete(cacheKey);
	return result;
}

export async function getConfiguredMarketIndicator(
	symbol:string,indicator:TwelveDataIndicator,interval:string,outputsize:number,keys:MarketProviderKeys,
){
	const adapter=getTwelveDataAdapter(keys);
	if(!adapter?.getIndicator)return null;
	const cacheKey=`${fingerprint(adapter.key)}:${symbol}:${indicator}:${interval}:${outputsize}`;
	const cached=indicatorCache.get(cacheKey);
	if(cached)return cached;
	const pending=attempt(adapter,()=>adapter.getIndicator!(symbol,indicator,interval,outputsize));
	indicatorCache.set(cacheKey,pending);
	try{return await pending}catch(error){indicatorCache.delete(cacheKey);throw error}
}

export async function getConfiguredMarketState(keys:MarketProviderKeys){
	const adapter=getTwelveDataAdapter(keys);
	if(!adapter?.getMarketState)return null;
	const cacheKey=fingerprint(adapter.key);
	const cached=marketStateCache.get(cacheKey);
	if(cached)return cached;
	const pending=attempt(adapter,()=>adapter.getMarketState!());
	marketStateCache.set(cacheKey,pending);
	try{return await pending}catch(error){marketStateCache.delete(cacheKey);throw error}
}

export async function getMarketProviderReadiness(keys:MarketProviderKeys,options:{force?:boolean}={}){
	const configured=adapters(keys);
	const byId=new Map(configured.map(adapter=>[adapter.id,adapter]));
	const specs=[
		{id:'alpaca' as const,name:'Alpaca',variable:'ALPACA_API_KEY and ALPACA_API_SECRET',categories:['STOCK','CRYPTO'],feed:(keys.alpacaDataFeed??'iex').toUpperCase(),capabilities:['stock_quotes','crypto_quotes','intraday_ohlcv'],rateLimit:`Feed: ${keys.alpacaDataFeed??'iex'}; feed entitlement determines eligible symbols and coverage.`},
		{id:'twelveData' as const,name:'Twelve Data',variable:'TWELVE_DATA_API_KEY',categories:['STOCK','FOREX','CRYPTO'],capabilities:['quotes','intraday_candles','daily_weekly_monthly_history','symbol_search','technical_indicators','market_state'],rateLimit:'Requests are paced to one every 8 seconds; plan quotas and symbol access vary.'},
		{id:'finnhub' as const,name:'Finnhub',variable:'FINNHUB_API_KEY',categories:['STOCK'],capabilities:['stock_quotes','stock_candles'],rateLimit:'Requests are paced to one per second; plan quotas and symbol access vary.'},
		{id:'tiingo' as const,name:'Tiingo',variable:'TIINGO_API_KEY',categories:['STOCK'],feed:'IEX',capabilities:['iex_stock_quotes'],rateLimit:'IEX-only quote data; plan quotas and data entitlements vary. Not consolidated US market coverage.'},
		{id:'alphaVantage' as const,name:'Alpha Vantage',variable:'ALPHA_VANTAGE_API_KEY',categories:['STOCK','FOREX','CRYPTO'],capabilities:['stock_quotes','stock_forex_crypto_history'],rateLimit:'Requests are paced to one every 12 seconds; plan quotas and symbol access vary.'},
		{id:'massive' as const,name:'Massive',variable:'MASSIVE_API_KEY',categories:['INDEX','STOCK','FOREX','CRYPTO'],capabilities:['stock_nbbo','historical_ohlcv'],rateLimit:'Requests are paced to one per second; subscription and exchange entitlements vary.'},
		{id:'fmp' as const,name:'Financial Modeling Prep',variable:'FMP_API_KEY',categories:['STOCK','INDEX'],capabilities:['historical_candles','reference_symbol_search'],rateLimit:'Requests are paced to one per second; plan quotas and symbol access vary.'},
	];
	return Promise.all(specs.map(async spec=>{
		const adapter=byId.get(spec.id);
		const withStreamHealth=<T extends object>(value:T)=>spec.id==='alpaca'
			?{...value,websocketHealth:getAlpacaStreamHealth()}
			:value;
		if(!adapter)return withStreamHealth({...spec,configured:false,status:'NOT_CONFIGURED' as const,checkedAt:null,responseTimeMs:null});
		if(spec.id==='twelveData'&&process.env.NODE_ENV==='production'&&!keys.productionLicenseConfirmed){
			return withStreamHealth({...spec,configured:true,status:'LICENSE_REVIEW_REQUIRED' as const,checkedAt:null,responseTimeMs:null});
		}
		const current=providerHealth.get(spec.id);
		if(!options.force&&current?.fingerprint===fingerprint(adapter.key)&&
			(current.status==='CONNECTED'||current.status==='STALE_DATA')){
			return withStreamHealth({...spec,configured:true,status:current.status,checkedAt:current.checkedAt,
				...(current.status==='STALE_DATA'?{errorCode:'STALE_DATA'}:{}),
				responseTimeMs:current.responseTimeMs,
				lastSuccessfulRequestAt:current.lastSuccessfulRequestAt??null,lastDataAt:current.lastDataAt??null,
				dataAgeMs:current.lastDataAt?Math.max(0,Date.now()-Date.parse(current.lastDataAt)):null,
				rateLimitErrors:current.rateLimitErrors,providerErrors:current.providerErrors});
		}
		if(!options.force&&current?.fingerprint===fingerprint(adapter.key)&&current.status==='ERROR'&&(current.failureUntil??0)>Date.now()){
			return withStreamHealth({...spec,configured:true,status:'ERROR' as const,checkedAt:current.checkedAt,errorCode:current.errorCode,
				httpStatus:current.httpStatus??null,
				responseTimeMs:current.responseTimeMs,
				lastSuccessfulRequestAt:current.lastSuccessfulRequestAt??null,lastDataAt:current.lastDataAt??null,
				rateLimitErrors:current.rateLimitErrors,providerErrors:current.providerErrors});
		}
		try{
			if(adapter.getQuote){
				await attempt(adapter,()=>adapter.getQuote!({
					id:'AAPL',ticker:'AAPL',name:'Apple Inc.',type:'STOCK',currency:'USD',
				}));
			}else if(adapter.search){
				await attempt(adapter,()=>adapter.search!('AAPL',1));
			}else{
				return withStreamHealth({...spec,configured:true,status:'NOT_CHECKED' as const,checkedAt:null,responseTimeMs:null});
			}
			const health=providerHealth.get(spec.id);
			const status=health?.status==='STALE_DATA'?'STALE_DATA' as const:'CONNECTED' as const;
			return withStreamHealth({...spec,configured:true,status,...(status==='STALE_DATA'?{errorCode:'STALE_DATA'}:{}),checkedAt:health?.checkedAt??new Date().toISOString(),
				responseTimeMs:health?.responseTimeMs??null,
				lastSuccessfulRequestAt:health?.lastSuccessfulRequestAt??null,lastDataAt:health?.lastDataAt??null,
				dataAgeMs:health?.lastDataAt?Math.max(0,Date.now()-Date.parse(health.lastDataAt)):null,
				rateLimitErrors:health?.rateLimitErrors??0,providerErrors:health?.providerErrors??0});
		}catch(error){
			const health=providerHealth.get(spec.id);
			return withStreamHealth({...spec,configured:true,status:'ERROR' as const,checkedAt:health?.checkedAt??new Date().toISOString(),errorCode:errorCode(error),
				httpStatus:health?.httpStatus??(error&&typeof error==='object'&&'status'in error&&typeof error.status==='number'?error.status:null),
				responseTimeMs:health?.responseTimeMs??null,
				lastSuccessfulRequestAt:health?.lastSuccessfulRequestAt??null,lastDataAt:health?.lastDataAt??null,
				rateLimitErrors:health?.rateLimitErrors??0,providerErrors:health?.providerErrors??0});
		}
	}));
}
