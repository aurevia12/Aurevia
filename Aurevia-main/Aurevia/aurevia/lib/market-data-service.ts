import {MARKET_ASSETS,MarketDataError,TIMEFRAMES,isExternalMarketDataSource,type LiveMarketAsset,type MarketQuote,type TimeframeId} from '@/lib/live-market';
import type {ServerConfiguration} from '@/lib/config/env';
import {getConfiguredMarketHistory,getConfiguredMarketIndicator,getConfiguredMarketQuote,getConfiguredMarketSearch,isMarketQuoteConsistent,type MarketHistoryRange,type MarketProviderKeys} from '@/lib/market-data/provider-manager';
import type {TwelveDataIndicator} from '@/lib/providers/twelve-data-market-data';
import {getFreeMarketQuote} from '@/lib/free-market-quotes';
import {normalizeChartCandles} from '@/lib/chart-candles';

const maximumFreshQuoteAgeMs=5*60_000;
const configuredQuoteBudgetMs=1_500;
const configuredUtilityBudgetMs=1_500;
const freeDataBudgetMs=5_000;

type QuoteLookupOptions={maxWaitMs?:number;priority?:number};

async function withinBudget<T>(operation:Promise<T>,budgetMs:number){
	let timer:ReturnType<typeof setTimeout>|undefined;
	const outcome=await Promise.race([
		operation.then(value=>({completed:true as const,value}),error=>({completed:true as const,error})),
		new Promise<{completed:false}>(resolve=>{
			timer=setTimeout(()=>resolve({completed:false}),budgetMs);
		}),
	]);
	if(timer)clearTimeout(timer);
	if(!outcome.completed)return outcome;
	if('error'in outcome)throw outcome.error;
	return outcome;
}

export function getAdditionalMarketProviderKeys(marketData:ServerConfiguration['marketData']):MarketProviderKeys{
	return {
		binanceApiKey:marketData.binanceApiKey,
		coingeckoApiKey:marketData.coingeckoApiKey,
		coinMarketCapApiKey:marketData.coinMarketCapApiKey,
		massiveApiKey:marketData.massiveApiKey,
		massiveApiBaseUrl:marketData.massiveApiBaseUrl,
		frankfurterApiUrl:marketData.frankfurterApiUrl,
		twelveDataApiKey:marketData.twelveDataApiKey,
		twelveDataBaseUrl:marketData.twelveDataBaseUrl,
		twelveDataWebSocketUrl:marketData.twelveDataWebSocketUrl,
		productionLicenseConfirmed:marketData.productionLicenseConfirmed,
		finnhubApiKey:marketData.finnhubApiKey,
		alphaVantageApiKey:marketData.alphaVantageApiKey,
		fmpApiKey:marketData.fmpApiKey,
	};
}

function freeSymbolCandidates(asset:LiveMarketAsset){
	return [...new Set([asset.id,asset.ticker].filter(Boolean))];
}

async function quoteFromFreeProviders(asset:LiveMarketAsset,providers:MarketProviderKeys):Promise<MarketQuote|null>{
	for(const symbol of freeSymbolCandidates(asset)){
		const free=await getFreeMarketQuote(symbol,{
			binanceApiKey:providers.binanceApiKey,
			coingeckoApiKey:providers.coingeckoApiKey,
			coinMarketCapApiKey:providers.coinMarketCapApiKey,
			massiveApiKey:providers.massiveApiKey,
			frankfurterApiUrl:providers.frankfurterApiUrl,
		});
		if(!free||free.symbol.replace(/[^A-Z0-9]/gi,'').toUpperCase()!==symbol.replace(/[^A-Z0-9]/gi,'').toUpperCase())continue;
		const previousClose=free.previousClose??null;
		const change=free.change??(previousClose!=null?free.price-previousClose:0);
		const changePercent=free.changePercent??(previousClose?((free.price-previousClose)/previousClose)*100:0);
		return {
			asset,
			price:free.price,
			bid:null,
			ask:null,
			change,
			changePercent,
			dataStatus:free.dataStatus??(free.isStale?'STALE':'LIVE'),
			marketStatus:'UNKNOWN',
			previousClose,
			open:null,
			volume:null,
			dayLow:null,
			dayHigh:null,
			fiftyTwoWeekLow:null,
			fiftyTwoWeekHigh:null,
			updatedAt:free.updatedAt,
			isStale:free.isStale,
			...(free.isStale?{staleReason:'Free provider mark may be delayed.'}:{}),
			sparkline:free.sparkline||[],
			source:free.source,
		};
	}
	return null;
}

export async function getMarketQuoteWithFallback(asset:LiveMarketAsset,providers:MarketProviderKeys,options:QuoteLookupOptions={}){
	const startedAt=Date.now();
	const remainingBudget=()=>options.maxWaitMs===undefined
		?Number.POSITIVE_INFINITY
		:Math.max(0,options.maxWaitMs-(Date.now()-startedAt));
	const externalMarketDataDisabled=process.env.AUREVIA_E2E_DISABLE_EXTERNAL_MARKET_DATA==='1';
	const hasConfiguredProvider=Boolean(
		providers.twelveDataApiKey||providers.finnhubApiKey||providers.alphaVantageApiKey||providers.fmpApiKey,
	);
	if(externalMarketDataDisabled){
		throw new MarketDataError('External market data is disabled for this test environment.',503);
	}

	// 1) Configured paid/env providers
	let staleQuote:MarketQuote|null=null;
	if(hasConfiguredProvider&&remainingBudget()>0){
		try{
			const outcome=await withinBudget(getConfiguredMarketQuote(asset,providers,{priority:options.priority}),Math.min(configuredQuoteBudgetMs,remainingBudget()));
			if(outcome.completed){
				const quote=outcome.value;
				if(quote){
					const timestamp=Date.parse(quote.updatedAt);
					if(Number.isFinite(timestamp)){
						const age=Date.now()-timestamp;
						if(age>=-5_000){
							const normalized={
								...quote,
								isStale:quote.isStale===true||age < -5_000||age>maximumFreshQuoteAgeMs,
								dataStatus:quote.dataStatus??(quote.isStale===true||age>maximumFreshQuoteAgeMs?'STALE':age>60_000?'DELAYED':'LIVE'),
								...(quote.isStale===true
									?{staleReason:quote.staleReason||'Provider marked quote stale.'}
									:age < -5_000
										?{staleReason:'Provider quote has a future timestamp.'}
										:age>maximumFreshQuoteAgeMs
											?{staleReason:'Provider quote timestamp is older than five minutes.'}
											:{}),
							};
							if(!normalized.isStale)return normalized;
							staleQuote=normalized;
						}
					}
				}
			}
		}catch{/* fall through to free */ }
	}

	// 2) Free built-in providers (always on, no API keys)
	const freeBudget=Math.min(freeDataBudgetMs,remainingBudget());
	const freeOutcome=freeBudget>0
		?await withinBudget(quoteFromFreeProviders(asset,providers),freeBudget)
		:{completed:false as const};
	const free=freeOutcome.completed?freeOutcome.value:null;
	if(free){
		const timestamp=Date.parse(free.updatedAt);
		const age=Date.now()-timestamp;
		const isStale=free.isStale||!Number.isFinite(timestamp)||age < -5_000||age>maximumFreshQuoteAgeMs;
		const normalized={
			...free,
			isStale,
			...(isStale?{staleReason:free.staleReason||'Free provider quote is older than five minutes or has an invalid timestamp.'}:{}),
		};
		if(!isStale){
			if(isMarketQuoteConsistent(asset,normalized))return normalized;
		}
		if(isStale&&(!staleQuote||timestamp>Date.parse(staleQuote.updatedAt)))staleQuote=normalized;
	}
	if(staleQuote)return staleQuote;
	throw new MarketDataError('No external market quote is currently available.',503);
}

export async function getMarketHistoryWithFallback(
	asset:LiveMarketAsset,timeframe:TimeframeId,providers:MarketProviderKeys,range?:MarketHistoryRange,
){
	const history=await getConfiguredMarketHistory(asset,timeframe,providers,range);
	if(!history?.candles.length||!isExternalMarketDataSource(history.source)){
		throw new MarketDataError('No eligible external historical-data provider is currently available.',503);
	}
	const selection=TIMEFRAMES.find(item=>item.id===timeframe);
	if(!selection)throw new MarketDataError('Unsupported market timeframe.',400);
	const candles=normalizeChartCandles(history.candles);
	if(!candles.length)throw new MarketDataError('External provider returned no valid historical candles.',503);
	return {
		quote:null,
		candles,
		timeframe,
		interval:selection.interval,
		source:history.source,
		exchange:history.exchange,
		isStale:history.isStale,
		...(history.staleReason?{staleReason:history.staleReason}:{}),
	};
}

export async function searchMarketSymbols(query:string,limit:number,providers:MarketProviderKeys){
	let results:unknown[]|null=null;
	try{
		const outcome=await withinBudget(getConfiguredMarketSearch(query,limit,providers),configuredUtilityBudgetMs);
		if(outcome.completed)results=outcome.value;
	}
	catch(error){
		console.warn('[market-data] Configured search unavailable; using the internal asset catalogue.',{
			errorType:error instanceof Error?error.name:'UnknownError',
		});
	}
	if(results?.length)return {results,source:'Twelve Data'};
	const normalizedQuery=query.trim().toLowerCase();
	return {
		results:MARKET_ASSETS
			.filter(asset=>`${asset.id} ${asset.ticker} ${asset.name}`.toLowerCase().includes(normalizedQuery))
			.slice(0,limit)
			.map(asset=>({symbol:asset.ticker,name:asset.name,type:asset.type,currency:asset.currency})),
		source:'Aurevia Internal',
	};
}

export async function getMarketIndicator(
	symbol:string,indicator:TwelveDataIndicator,timeframe:TimeframeId,outputsize:number,providers:MarketProviderKeys,
){
	const selection=TIMEFRAMES.find(item=>item.id===timeframe);
	if(!selection)throw new MarketDataError('Unsupported indicator timeframe.',400);
	const outcome=await withinBudget(getConfiguredMarketIndicator(symbol,indicator,selection.interval,outputsize,providers),configuredUtilityBudgetMs);
	if(!outcome.completed||!outcome.value)throw new MarketDataError('Configured market indicator is temporarily unavailable.',503);
	return outcome.value;
}
