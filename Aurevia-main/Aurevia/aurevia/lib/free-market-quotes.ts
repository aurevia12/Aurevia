import {createHash} from 'node:crypto';
import Bottleneck from 'bottleneck';

/**
 * Free market quotes + candle helpers for 24/7 platform operation.
 * Optional provider keys are server-side only and sent to their matching provider.
 *
 * Fallback chain: Binance -> CoinGecko -> CoinMarketCap -> Massive -> Frankfurter -> Yahoo Finance -> Stooq
 */
export type FreeMarketProviderConfig={
	binanceApiKey?:string;
	coingeckoApiKey?:string;
	coinMarketCapApiKey?:string;
	massiveApiKey?:string;
	massiveApiBaseUrl?:string;
	frankfurterApiUrl?:string;
};

export type FreeQuote = {
	symbol: string;
	price: number;
	previousClose?: number | null;
	change?: number;
	changePercent?: number;
	updatedAt: string;
	source: 'Binance' | 'CoinGecko' | 'CoinMarketCap' | 'Massive' | 'Frankfurter' | 'Yahoo Finance' | 'Stooq' | 'Aurevia Internal';
	isStale: boolean;
	dataStatus?:'LIVE'|'DELAYED'|'CACHED'|'STALE';
	staleReason?:string;
	sparkline?: number[];
};

export type FreeCandle = {
	time: number;
	open: number;
	high: number;
	low: number;
	close: number;
	volume: number | null;
};

export type FreeTopOfBook={
	bid:number;
	ask:number;
	updatedAt:string;
	source:'Binance'|'Massive';
	timestampKind:'OBSERVED'|'PROVIDER';
	isStale:boolean;
};

export type MassiveProviderDiagnostic={
	configured:boolean;
	status:'NOT_CONFIGURED'|'NOT_CHECKED'|'CONNECTED'|'ERROR';
	endpoint:string|null;
	checkedAt:string|null;
	httpStatus:number|null;
	errorCode:string|null;
	dataTimestamp:string|null;
	dataAgeMs:number|null;
	remainingQuota:string|null;
};

const MAX_QUOTE_AGE_MS=5*60_000;
const BINANCE_PUBLIC_API_BASE_URL='https://data-api.binance.vision/api/v3';
const MASSIVE_API_BASE_URL='https://api.massive.com';
const COINGECKO_BASE_URL='https://api.coingecko.com/api/v3';
const COINGECKO_ID_CACHE_TTL_MS=6*60*60_000;
const COINGECKO_MAX_CACHE_ENTRIES=500;
const coinGeckoIdCache=new Map<string,{id:string;expiresAt:number}>();
const coinGeckoIdRequests=new Map<string,Promise<string|null>>();
const COINGECKO_MIN_REQUEST_INTERVAL_MS=2_500;
const COINGECKO_RATE_LIMIT_FALLBACK_MS=60_000;
const COINGECKO_MAX_RATE_LIMIT_COOLDOWN_MS=5*60_000;
const FREE_PROVIDER_MAX_COOLDOWN_MS=15*60_000;
const FREE_QUOTE_CACHE_TTL_MS=10_000;
const FREE_QUOTE_CACHE_MAX_ENTRIES=500;
const freeProviderCooldowns=new Map<string,{until:number;failures:number;httpStatus?:number}>();
const freeQuoteCache=new Map<string,{quote:FreeQuote;cachedAt:number}>();
const pendingFreeQuoteRequests=new Map<string,Promise<FreeQuote|null>>();
const freeProviderLimiters=new Map<string,Bottleneck>();
const massiveDiagnostics=new Map<string,Omit<MassiveProviderDiagnostic,'configured'|'dataAgeMs'>&{dataTimestamp:string|null}>();
const massiveTopOfBookRequests=new Map<string,Promise<FreeTopOfBook|null>>();
const coinGeckoResponseCache=new Map<string,{value:unknown;expiresAt:number}>();
const coinGeckoResponseRequests=new Map<string,Promise<unknown|null>>();
let coinGeckoRequestQueue:Promise<void>=Promise.resolve();
let coinGeckoNextRequestAt=0;
let coinGeckoRateLimitedUntil=0;

export function resetFreeProviderCooldownsForTests(){
	freeProviderCooldowns.clear();
	massiveDiagnostics.clear();
	massiveTopOfBookRequests.clear();
	freeQuoteCache.clear();
	pendingFreeQuoteRequests.clear();
	freeProviderLimiters.clear();
	freeProviderProbeCache=null;
	pendingFreeProviderProbe=null;
}

function quoteTimestamp(value:unknown,multiplier=1){
	if(typeof value!=='number'||!Number.isFinite(value)||value<=0)return null;
	const timestamp=value*multiplier;
	if(!Number.isFinite(timestamp)||timestamp<=0)return null;
	const age=Date.now()-timestamp;
	if(age<0)return null;
	return {updatedAt:new Date(timestamp).toISOString(),isStale:age>MAX_QUOTE_AGE_MS};
}

function dateOnlyTimestamp(value:unknown){
	if(typeof value!=='string'||!/^\d{4}-\d{2}-\d{2}$/.test(value))return null;
	const timestamp=Date.parse(`${value}T00:00:00.000Z`);
	if(!Number.isFinite(timestamp)||new Date(timestamp).toISOString().slice(0,10)!==value||timestamp>Date.now())return null;
	return {updatedAt:new Date(timestamp).toISOString(),isStale:true};
}

const CRYPTO_BINANCE: Record<string, string> = {
	BTCUSDT: 'BTCUSDT',
	ETHUSDT: 'ETHUSDT',
	SOLUSDT: 'SOLUSDT',
	XRPUSDT: 'XRPUSDT',
	DOGEUSDT: 'DOGEUSDT',
	ADAUSDT: 'ADAUSDT',
	AVAXUSDT: 'AVAXUSDT',
	LINKUSDT: 'LINKUSDT',
	LTCUSDT: 'LTCUSDT',
	MATICUSDT: 'MATICUSDT',
	DOTUSDT: 'DOTUSDT',
	BNBUSDT: 'BNBUSDT',
	SHIBUSDT: 'SHIBUSDT',
};

const CRYPTO_COINGECKO: Record<string, string> = {
	BTC: 'bitcoin', ETH: 'ethereum', SOL: 'solana', XRP: 'ripple',
	DOGE: 'dogecoin', ADA: 'cardano', AVAX: 'avalanche-2', LINK: 'chainlink',
	LTC: 'litecoin', MATIC: 'matic-network', DOT: 'polkadot', BNB: 'binancecoin', SHIB: 'shiba-inu',
};

function coinGeckoHeaders(apiKey=''):Record<string,string>{
	return apiKey?{'x-cg-demo-api-key':apiKey}:{};
}

function coinGeckoCredentialScope(apiKey:string){
	return createHash('sha256').update(apiKey).digest('hex');
}

function setBoundedCacheValue<T>(cache:Map<string,T>,key:string,value:T){
	cache.delete(key);
	cache.set(key,value);
	if(cache.size>COINGECKO_MAX_CACHE_ENTRIES){
		const oldestKey=cache.keys().next().value;
		if(oldestKey!==undefined)cache.delete(oldestKey);
	}
}

function coinGeckoResponseCacheTtl(path:string){
	if(path.startsWith('/search?'))return COINGECKO_ID_CACHE_TTL_MS;
	if(path.startsWith('/simple/price?'))return 20_000;
	if(path.includes('/ohlc?'))return 5*60_000;
	return 0;
}

async function requestCoinGeckoJson(path:string,apiKey='',timeoutMs=2_000):Promise<unknown|null>{
	const scope=coinGeckoCredentialScope(apiKey);
	const cacheKey=`${scope}:${path}`;
	const cacheEnabled=process.env.NODE_ENV!=='test';
	if(cacheEnabled){
		const cached=coinGeckoResponseCache.get(cacheKey);
		if(cached&&cached.expiresAt>Date.now())return cached.value;
		coinGeckoResponseCache.delete(cacheKey);
	}
	if(Date.now()<coinGeckoRateLimitedUntil)return null;
	const pending=cacheEnabled?coinGeckoResponseRequests.get(cacheKey):undefined;
	if(pending)return pending;

	const request=(async()=>{
		const operation=async()=>{
			if(process.env.NODE_ENV!=='test'){
				const waitMs=Math.max(0,coinGeckoNextRequestAt-Date.now());
				if(waitMs>0)await new Promise(resolve=>setTimeout(resolve,waitMs));
				if(Date.now()<coinGeckoRateLimitedUntil)return null;
				coinGeckoNextRequestAt=Date.now()+COINGECKO_MIN_REQUEST_INTERVAL_MS;
			}
			const controller=new AbortController();
			const timer=setTimeout(()=>controller.abort(),timeoutMs);
			try{
				const response=await fetch(`${COINGECKO_BASE_URL}${path}`,{
					signal:controller.signal,
					headers:{Accept:'application/json',...coinGeckoHeaders(apiKey)},
					cache:'no-store',
				});
				if(response.status===429){
					const retryAfter=Number(response.headers.get('retry-after'));
					const cooldown=Number.isFinite(retryAfter)&&retryAfter>0
						?Math.min(retryAfter*1000,COINGECKO_MAX_RATE_LIMIT_COOLDOWN_MS)
						:COINGECKO_RATE_LIMIT_FALLBACK_MS;
					const jitteredCooldown=Math.round(cooldown*(0.9+Math.random()*0.2));
					coinGeckoRateLimitedUntil=Math.max(coinGeckoRateLimitedUntil,Date.now()+jitteredCooldown);
					return null;
				}
				if(!response.ok)return null;
				const value=await response.json() as unknown;
				const ttl=coinGeckoResponseCacheTtl(path);
				if(cacheEnabled&&ttl>0)setBoundedCacheValue(coinGeckoResponseCache,cacheKey,{value,expiresAt:Date.now()+ttl});
				return value;
			}catch{return null}
			finally{clearTimeout(timer)}
		};
		if(process.env.NODE_ENV==='test')return operation();
		const queued=coinGeckoRequestQueue.then(operation,operation);
		coinGeckoRequestQueue=queued.then(()=>undefined,()=>undefined);
		return queued;
	})();
	if(cacheEnabled)coinGeckoResponseRequests.set(cacheKey,request);
	try{return await request}
	finally{if(cacheEnabled)coinGeckoResponseRequests.delete(cacheKey)}
}

async function resolveCoinGeckoId(symbol:string,apiKey=''):Promise<string|null>{
	const normalized=normalizeSymbol(symbol);
	if(!normalized)return null;
	const cacheKey=`${coinGeckoCredentialScope(apiKey)}:${normalized}`;
	const cached=coinGeckoIdCache.get(cacheKey);
	if(cached&&cached.expiresAt>Date.now())return cached.id;
	coinGeckoIdCache.delete(cacheKey);
	const pending=coinGeckoIdRequests.get(cacheKey);
	if(pending)return pending;

	const request=(async()=>{
		const data=await requestCoinGeckoJson(
			`/search?query=${encodeURIComponent(symbol.trim())}`,
			apiKey,
		) as {coins?:Array<{id?:unknown;symbol?:unknown}>}|null;
		const candidates=(data?.coins??[]).filter((coin):coin is {id:string;symbol:string}=>
			typeof coin.id==='string'&&typeof coin.symbol==='string'&&normalizeSymbol(coin.symbol)===normalized);
		const preferredId=CRYPTO_COINGECKO[normalized]||CRYPTO_COINGECKO[symbol.toUpperCase()];
		const preferred=candidates.find(coin=>coin.id===preferredId);
		const id=preferred?.id??(candidates.length===1?candidates[0].id:null);
		if(id)setBoundedCacheValue(coinGeckoIdCache,cacheKey,{id,expiresAt:Date.now()+COINGECKO_ID_CACHE_TTL_MS});
		return id;
	})();
	coinGeckoIdRequests.set(cacheKey,request);
	try{return await request}
	finally{coinGeckoIdRequests.delete(cacheKey)}
}
const CRYPTO_MASSIVE:Record<string,string>={
	BTC:'X:BTC-USD',ETH:'X:ETH-USD',SOL:'X:SOL-USD',XRP:'X:XRP-USD',DOGE:'X:DOGE-USD',
	ADA:'X:ADA-USD',AVAX:'X:AVAX-USD',LINK:'X:LINK-USD',LTC:'X:LTC-USD',DOT:'X:DOT-USD',
	BNB:'X:BNB-USD',SHIB:'X:SHIB-USD',
};
const COINGECKO_HISTORY_DAYS:Record<string,string>={'5d':'7','1mo':'30','3mo':'90','1y':'365','5y':'max'};

const FX_BASES = new Set(['USD','EUR', 'GBP', 'JPY', 'CHF', 'CAD', 'AUD', 'NZD']);

const YAHOO_ALIASES: Record<string, string> = {
	DJI: '^DJI', SPX: '^GSPC', NASDAQ: '^IXIC', SP100: '^OEX', NDX: '^NDX',
	DAX: '^GDAXI', IBEX: '^IBEX', NIKKEI: '^N225', MERV: '^MERV',
	EURGBP: 'EURGBP=X', EURUSD: 'EURUSD=X', GBPUSD: 'GBPUSD=X', USDJPY: 'USDJPY=X',
	BTC: 'BTC-USD', ETH: 'ETH-USD',
	AAPL: 'AAPL', MSFT: 'MSFT', NVDA: 'NVDA', AMZN: 'AMZN', GOOGL: 'GOOGL', TSLA: 'TSLA',
	XAU: 'GC=F', XAG: 'SI=F', GOLD: 'GC=F', SILVER: 'SI=F',
};

const STOOQ_ALIASES: Record<string, string> = {
	DJI: '^dji', SPX: '^spx', NASDAQ: '^ndq',
	AAPL: 'aapl.us', MSFT: 'msft.us', NVDA: 'nvda.us', AMZN: 'amzn.us', GOOGL: 'googl.us', TSLA: 'tsla.us',
};

function normalizeSymbol(symbol: string) {
	return symbol.toUpperCase().replace(/[^A-Z0-9]/g, '');
}

function providerCooldownKey(url:string,headers:Record<string,string>){
	const credential=Object.entries(headers).find(([name])=>/authorization|api.?key|token/i.test(name))?.[1]||'public';
	return `${new URL(url).hostname}:${createHash('sha256').update(credential).digest('hex')}`;
}

function massiveDiagnosticKey(apiKey:string,apiBaseUrl=MASSIVE_API_BASE_URL){
	return providerCooldownKey(`${apiBaseUrl.replace(/\/+$/,'')}/v2/last/nbbo/AAPL`,{Authorization:`Bearer ${apiKey}`});
}

export function getMassiveProviderDiagnostic(apiKey='',apiBaseUrl=MASSIVE_API_BASE_URL):MassiveProviderDiagnostic{
	if(!apiKey)return {
		configured:false,status:'NOT_CONFIGURED',endpoint:null,checkedAt:null,httpStatus:null,errorCode:null,
		dataTimestamp:null,dataAgeMs:null,remainingQuota:null,
	};
	const key=massiveDiagnosticKey(apiKey,apiBaseUrl);
	const diagnostic=massiveDiagnostics.get(key);
	return {
		configured:true,status:diagnostic?.status??'NOT_CHECKED',
		endpoint:diagnostic?.endpoint??'/v2/last/nbbo/AAPL',
		checkedAt:diagnostic?.checkedAt??null,httpStatus:diagnostic?.httpStatus??null,
		errorCode:diagnostic?.errorCode??null,dataTimestamp:diagnostic?.dataTimestamp??null,
		dataAgeMs:diagnostic?.dataTimestamp?Math.max(0,Date.now()-Date.parse(diagnostic.dataTimestamp)):null,
		remainingQuota:diagnostic?.remainingQuota??null,
	};
}

function setMassiveDiagnostic(
	key:string,
	diagnostic:Omit<MassiveProviderDiagnostic,'configured'|'dataAgeMs'>,
){
	massiveDiagnostics.delete(key);
	massiveDiagnostics.set(key,diagnostic);
	if(massiveDiagnostics.size>100){
		const oldest=massiveDiagnostics.keys().next().value;
		if(oldest!==undefined)massiveDiagnostics.delete(oldest);
	}
}

function freeProviderRateLimitStatus(url:string,headers:Record<string,string>,hasQuote:boolean){
	let cooldown:ReturnType<typeof freeProviderCooldowns.get>;
	try{cooldown=freeProviderCooldowns.get(providerCooldownKey(url,headers))}
	catch{return 'UNKNOWN' as const}
	if(cooldown&&cooldown.until>Date.now()&&cooldown.httpStatus===429)return 'RATE_LIMITED' as const;
	return hasQuote?'CLEAR' as const:'UNKNOWN' as const;
}

function providerRetryAfter(response:Response){
	const value=response.headers.get('retry-after')?.trim();
	if(!value)return 0;
	const seconds=Number(value);
	const delay=Number.isFinite(seconds)?seconds*1000:Date.parse(value)-Date.now();
	return Number.isFinite(delay)&&delay>0?Math.min(delay,FREE_PROVIDER_MAX_COOLDOWN_MS):0;
}

function setFreeProviderCooldown(key:string,retryAfterMs=0,httpStatus?:number){
	const current=freeProviderCooldowns.get(key);
	const failures=(current?.failures??0)+1;
	const exponential=Math.min(30_000*2**Math.min(failures-1,4),FREE_PROVIDER_MAX_COOLDOWN_MS);
	const jittered=Math.round(exponential*(0.8+Math.random()*0.4));
	freeProviderCooldowns.set(key,{
		failures,
		until:Date.now()+Math.max(retryAfterMs,jittered),
		...(httpStatus?{httpStatus}:{}),
	});
	if(freeProviderCooldowns.size>100){
		const oldest=freeProviderCooldowns.keys().next().value;
		if(oldest!==undefined)freeProviderCooldowns.delete(oldest);
	}
}

function freeProviderLimiter(url:string){
	const host=new URL(url).hostname;
	const existing=freeProviderLimiters.get(host);
	if(existing)return existing;
	const minimumIntervals:Record<string,number>={
		'api.frankfurter.app':1_000,
		'api.frankfurter.dev':1_000,
		'api.massive.com':1_000,
		'pro-api.coinmarketcap.com':6_000,
		'query1.finance.yahoo.com':250,
		'stooq.com':1_000,
	};
	const limiter=new Bottleneck({
		maxConcurrent:1,
		minTime:minimumIntervals[host]??1_000,
		highWater:64,
		strategy:Bottleneck.strategy.OVERFLOW,
	});
	freeProviderLimiters.set(host,limiter);
	return limiter;
}

function scheduleFreeProviderRequest<T>(url:string,operation:()=>Promise<T>){
	return process.env.NODE_ENV==='test'?operation():freeProviderLimiter(url).schedule(operation);
}

async function fetchJson(url: string, timeoutMs = 2_000, headers:Record<string,string>={}): Promise<unknown | null> {
	if(process.env.AUREVIA_E2E_DISABLE_EXTERNAL_MARKET_DATA==='1')return null;
	let cooldownKey:string;
	try{cooldownKey=providerCooldownKey(url,headers)}catch{return null}
	const cooldown=freeProviderCooldowns.get(cooldownKey);
	if(cooldown&&cooldown.until>Date.now())return null;
	try {
		return await scheduleFreeProviderRequest(url,async()=>{
			const controller = new AbortController();
			const timer = setTimeout(() => controller.abort(), timeoutMs);
			try{
				const response = await fetch(url, {
					signal: controller.signal,
					headers: {
						Accept: 'application/json,text/csv,*/*',
						'User-Agent': 'AureviaExchange/1.0 (platform free-market)',
						...headers,
					},
					cache: 'no-store',
				});
				if (!response.ok) {
					if(response.status===429||response.status===401||response.status===403||response.status>=500){
						setFreeProviderCooldown(cooldownKey,providerRetryAfter(response),response.status);
					}
					return null;
				}
				freeProviderCooldowns.delete(cooldownKey);
				const type = response.headers.get('content-type') || '';
				if (type.includes('json')) return await response.json();
				const text = await response.text();
				try { return JSON.parse(text); } catch { return text; }
			} finally {
				clearTimeout(timer);
			}
		});
	} catch(error) {
		if(error instanceof Error&&error.name==='BottleneckError')return null;
		setFreeProviderCooldown(cooldownKey);
		return null;
	}
}

function classifyMassiveHttpFailure(status:number,responseBody:string){
	const detail=responseBody.toLowerCase();
	if(status===401||/invalid (api )?key|credential|authentication failed/.test(detail))return 'CREDENTIAL_REJECTED';
	if(status===429)return 'RATE_LIMITED';
	if(status===403){
		if(/exchange agreement|agreement required/.test(detail))return 'EXCHANGE_AGREEMENT_REQUIRED';
		if(/delayed|real.?time|sip/.test(detail))return 'DATA_ENTITLEMENT_RESTRICTED';
		if(/plan|subscription|tier|upgrade|entitlement|stocks/.test(detail))return 'PLAN_OR_PRODUCT_ENTITLEMENT_REQUIRED';
		return 'ACCESS_FORBIDDEN_UNSPECIFIED';
	}
	return 'HTTP_ERROR';
}

async function fetchMassiveJson(url:string,apiKey:string,symbol:string):Promise<unknown|null>{
	if(process.env.AUREVIA_E2E_DISABLE_EXTERNAL_MARKET_DATA==='1')return null;
	const headers={Authorization:`Bearer ${apiKey}`};
	const cooldownKey=providerCooldownKey(url,headers);
	const cooldown=freeProviderCooldowns.get(cooldownKey);
	if(cooldown&&cooldown.until>Date.now())return null;
	const endpoint=new URL(url).pathname;
	try{
		return await scheduleFreeProviderRequest(url,async()=>{
			const controller=new AbortController();
			const timer=setTimeout(()=>controller.abort(),2_000);
			try{
				const response=await fetch(url,{
					signal:controller.signal,
					headers:{
						Accept:'application/json',
						'User-Agent':'AureviaExchange/1.0 (platform market-data)',
						...headers,
					},
					cache:'no-store',
				});
				if(!response.ok){
					const responseBody=await response.text();
					const errorCode=classifyMassiveHttpFailure(response.status,responseBody);
					if(response.status===429||response.status===401||response.status===403||response.status>=500){
						setFreeProviderCooldown(cooldownKey,providerRetryAfter(response),response.status);
					}
					setMassiveDiagnostic(cooldownKey,{
						status:'ERROR',endpoint,checkedAt:new Date().toISOString(),httpStatus:response.status,errorCode,
						dataTimestamp:massiveDiagnostics.get(cooldownKey)?.dataTimestamp??null,
						remainingQuota:response.headers.get('x-ratelimit-remaining')??response.headers.get('ratelimit-remaining'),
					});
					console.warn('[market-data] Massive provider request failed.',{
						provider:'Massive',
						symbol,
						httpStatus:response.status,
						errorCode,
					});
					return null;
				}
				freeProviderCooldowns.delete(cooldownKey);
				setMassiveDiagnostic(cooldownKey,{
					status:'CONNECTED',endpoint,checkedAt:new Date().toISOString(),httpStatus:response.status,errorCode:null,
					dataTimestamp:massiveDiagnostics.get(cooldownKey)?.dataTimestamp??null,
					remainingQuota:response.headers.get('x-ratelimit-remaining')??response.headers.get('ratelimit-remaining'),
				});
				try{
					return await response.json();
				}catch{
					setFreeProviderCooldown(cooldownKey);
					setMassiveDiagnostic(cooldownKey,{
						status:'ERROR',endpoint,checkedAt:new Date().toISOString(),httpStatus:response.status,
						errorCode:'INVALID_PROVIDER_RESPONSE',dataTimestamp:massiveDiagnostics.get(cooldownKey)?.dataTimestamp??null,
						remainingQuota:response.headers.get('x-ratelimit-remaining')??response.headers.get('ratelimit-remaining'),
					});
					console.warn('[market-data] Massive provider returned invalid JSON.',{
						provider:'Massive',symbol,errorCode:'INVALID_PROVIDER_RESPONSE',
					});
					return null;
				}
			} finally {
				clearTimeout(timer);
			}
		});
	}catch(error){
		if(error instanceof Error&&error.name==='BottleneckError')return null;
		setFreeProviderCooldown(cooldownKey);
		setMassiveDiagnostic(cooldownKey,{
			status:'ERROR',endpoint,checkedAt:new Date().toISOString(),httpStatus:null,errorCode:'NETWORK_OR_TIMEOUT',
			dataTimestamp:massiveDiagnostics.get(cooldownKey)?.dataTimestamp??null,remainingQuota:null,
		});
		console.warn('[market-data] Massive provider request failed.',{
			provider:'Massive',symbol,errorCode:'REQUEST_FAILED',
		});
		return null;
	}
}

async function quoteBinance(symbol: string,apiKey=''): Promise<FreeQuote | null> {
	const key = normalizeSymbol(symbol);
	const pair = CRYPTO_BINANCE[symbol] || CRYPTO_BINANCE[key] || CRYPTO_BINANCE[symbol.toUpperCase()];
	if (!pair) return null;
	const data = (await fetchJson(`${BINANCE_PUBLIC_API_BASE_URL}/ticker/24hr?symbol=${pair}`,2_000,apiKey?{'X-MBX-APIKEY':apiKey}:{})) as
		| {lastPrice?: string; prevClosePrice?: string; priceChange?: string; priceChangePercent?: string;closeTime?:number} | null;
	const price = data?.lastPrice ? Number(data.lastPrice) : NaN;
	const timestamp=quoteTimestamp(data?.closeTime);
	if (!Number.isFinite(price) || price <= 0||!timestamp) return null;
	const previousClose = data?.prevClosePrice ? Number(data.prevClosePrice) : null;
	const change = data?.priceChange ? Number(data.priceChange) : previousClose != null ? price - previousClose : 0;
	const changePercent = data?.priceChangePercent ? Number(data.priceChangePercent) : previousClose ? ((price - previousClose) / previousClose) * 100 : 0;
	return {
		symbol, price,
		previousClose: Number.isFinite(previousClose as number) ? previousClose : null,
		change: Number.isFinite(change) ? change : 0,
		changePercent: Number.isFinite(changePercent) ? changePercent : 0,
		...timestamp,source: 'Binance',
	};
}

async function topOfBookBinance(symbol:string,apiKey=''):Promise<FreeTopOfBook|null>{
	const pair=CRYPTO_BINANCE[symbol.toUpperCase()];
	if(!pair)return null;
	const data=await fetchJson(
		`${BINANCE_PUBLIC_API_BASE_URL}/depth?symbol=${pair}&limit=10`,
		2_000,
		apiKey?{'X-MBX-APIKEY':apiKey}:{},
	) as {bids?:unknown;asks?:unknown}|null;
	const firstPrice=(levels:unknown)=>{
		if(!Array.isArray(levels)||!Array.isArray(levels[0]))return null;
		const price=Number(levels[0][0]);
		const quantity=Number(levels[0][1]);
		return Number.isFinite(price)&&price>0&&Number.isFinite(quantity)&&quantity>0?price:null;
	};
	const bid=firstPrice(data?.bids);
	const ask=firstPrice(data?.asks);
	if(bid===null||ask===null||bid>ask)return null;
	const timestamp=quoteTimestamp(Date.now());
	if(!timestamp)return null;
	return {bid,ask,...timestamp,source:'Binance',timestampKind:'OBSERVED'};
}

async function requestTopOfBookMassive(
	ticker:string,
	apiKey='',
	apiBaseUrl=MASSIVE_API_BASE_URL,
):Promise<FreeTopOfBook|null>{
	if(!apiKey)return null;
	const url=new URL(`/v2/last/nbbo/${encodeURIComponent(ticker)}`,`${apiBaseUrl.replace(/\/+$/,'')}/`);
	const data=await fetchMassiveJson(url.toString(),apiKey,ticker) as {
		status?:string;
		results?:{p?:number;P?:number;t?:number};
	}|null;
	if(!data){
		const diagnostic=getMassiveProviderDiagnostic(apiKey,apiBaseUrl);
		if(!diagnostic.checkedAt){
			const key=massiveDiagnosticKey(apiKey,apiBaseUrl);
			setMassiveDiagnostic(key,{
				status:'ERROR',endpoint:new URL(url).pathname,checkedAt:new Date().toISOString(),httpStatus:null,
				errorCode:'PROVIDER_REJECTED',dataTimestamp:massiveDiagnostics.get(key)?.dataTimestamp??null,
				remainingQuota:massiveDiagnostics.get(key)?.remainingQuota??null,
			});
		}
		return null;
	}
	if(data.status!=='OK'){
		const key=massiveDiagnosticKey(apiKey,apiBaseUrl);
		setMassiveDiagnostic(key,{
			status:'ERROR',endpoint:new URL(url).pathname,checkedAt:new Date().toISOString(),httpStatus:200,
			errorCode:'PROVIDER_REJECTED',dataTimestamp:massiveDiagnostics.get(key)?.dataTimestamp??null,
			remainingQuota:massiveDiagnostics.get(key)?.remainingQuota??null,
		});
		return null;
	}
	const bid=data?.results?.p;
	const ask=data?.results?.P;
	const timestamp=quoteTimestamp(data?.results?.t,1e-6);
	if(typeof bid!=='number'||!Number.isFinite(bid)||bid<=0||
		typeof ask!=='number'||!Number.isFinite(ask)||ask<=0||bid>ask||!timestamp){
		const key=massiveDiagnosticKey(apiKey,apiBaseUrl);
		setMassiveDiagnostic(key,{
			status:'ERROR',endpoint:new URL(url).pathname,checkedAt:new Date().toISOString(),httpStatus:200,
			errorCode:'INVALID_PROVIDER_RESPONSE',dataTimestamp:massiveDiagnostics.get(key)?.dataTimestamp??null,
			remainingQuota:massiveDiagnostics.get(key)?.remainingQuota??null,
		});
		return null;
	}
	const key=massiveDiagnosticKey(apiKey,apiBaseUrl);
	setMassiveDiagnostic(key,{
		status:'CONNECTED',endpoint:new URL(url).pathname,checkedAt:new Date().toISOString(),httpStatus:200,errorCode:null,
		dataTimestamp:timestamp.updatedAt,remainingQuota:massiveDiagnostics.get(key)?.remainingQuota??null,
	});
	return {bid,ask,...timestamp,source:'Massive',timestampKind:'PROVIDER'};
}

function topOfBookMassive(ticker:string,apiKey='',apiBaseUrl=MASSIVE_API_BASE_URL):Promise<FreeTopOfBook|null>{
	if(!apiKey)return Promise.resolve(null);
	const requestKey=`${massiveDiagnosticKey(apiKey,apiBaseUrl)}:${ticker}`;
	const pending=massiveTopOfBookRequests.get(requestKey);
	if(pending)return pending;
	const request=requestTopOfBookMassive(ticker,apiKey,apiBaseUrl);
	massiveTopOfBookRequests.set(requestKey,request);
	return request.finally(()=>{
		if(massiveTopOfBookRequests.get(requestKey)===request)massiveTopOfBookRequests.delete(requestKey);
	});
}

export async function getFreeMarketTopOfBook(
	asset:{id:string;ticker:string;type:string},
	providers:FreeMarketProviderConfig={},
):Promise<FreeTopOfBook|null>{
	if(asset.type==='CRYPTO'){
		return topOfBookBinance(normalizeSymbol(asset.ticker),providers.binanceApiKey);
	}
	if(asset.type==='STOCK'){
		return topOfBookMassive(asset.ticker,providers.massiveApiKey,providers.massiveApiBaseUrl);
	}
	return null;
}

async function quoteCoinGecko(symbol:string,apiKey=''):Promise<FreeQuote|null>{
	const normalized=normalizeSymbol(symbol);
	if(!CRYPTO_COINGECKO[normalized]&&!CRYPTO_COINGECKO[symbol.toUpperCase()])return null;
	const id=await resolveCoinGeckoId(symbol,apiKey);
	if (!id) return null;
	const data = await requestCoinGeckoJson(
		`/simple/price?ids=${encodeURIComponent(id)}&vs_currencies=usd&include_24hr_change=true&include_last_updated_at=true`,
		apiKey,
	) as Record<string, {usd?: number; usd_24h_change?: number;last_updated_at?:number}> | null;
	const price = data?.[id]?.usd;
	const timestamp=quoteTimestamp(data?.[id]?.last_updated_at,1_000);
	if (!Number.isFinite(price) || !price || price <= 0||!timestamp) return null;
	const changePercent = data?.[id]?.usd_24h_change ?? 0;
	const change = (price * changePercent) / 100;
	return {
		symbol, price, previousClose: price - change, change, changePercent,
		...timestamp,source: 'CoinGecko',
	};
}

function isoTimestamp(value:unknown){
	if(typeof value!=='string')return null;
	const timestamp=Date.parse(value);
	if(!Number.isFinite(timestamp)||timestamp<=0||timestamp>Date.now())return null;
	const age=Date.now()-timestamp;
	return {updatedAt:new Date(timestamp).toISOString(),isStale:age>MAX_QUOTE_AGE_MS};
}

async function quoteCoinMarketCap(symbol:string,apiKey=''):Promise<FreeQuote|null>{
	const key=normalizeSymbol(symbol);
	if(!apiKey||!CRYPTO_COINGECKO[key])return null;
	const url=new URL('https://pro-api.coinmarketcap.com/v1/cryptocurrency/quotes/latest');
	url.searchParams.set('symbol',key);
	url.searchParams.set('convert','USD');
	const data=await fetchJson(url.toString(),2_000,{'X-CMC_PRO_API_KEY':apiKey}) as {
		data?:Record<string,{quote?:Record<string,{price?:number;percent_change_24h?:number;last_updated?:string}>}>;
	}|null;
	const quote=data?.data?.[key]?.quote?.USD;
	const price=quote?.price;
	const changePercent=quote?.percent_change_24h??0;
	const timestamp=isoTimestamp(quote?.last_updated);
	if(!Number.isFinite(price)||!price||price<=0||!Number.isFinite(changePercent)||!timestamp)return null;
	const change=price*changePercent/100;
	return {symbol,price,previousClose:price-change,change,changePercent,...timestamp,source:'CoinMarketCap'};
}

async function quoteMassive(
	symbol:string,
	apiKey='',
	apiBaseUrl=MASSIVE_API_BASE_URL,
):Promise<FreeQuote|null>{
	const ticker=CRYPTO_MASSIVE[normalizeSymbol(symbol)];
	if(!ticker||!apiKey)return null;
	const url=new URL(`/v2/last/trade/${encodeURIComponent(ticker)}`,`${apiBaseUrl.replace(/\/+$/,'')}/`);
	const data=await fetchMassiveJson(url.toString(),apiKey,ticker) as {
		status?:string;
		results?:{p?:number;t?:number};
	}|null;
	if(data?.status!=='OK')return null;
	const price=data?.results?.p;
	const timestamp=quoteTimestamp(data?.results?.t,1e-6);
	if(!Number.isFinite(price)||!price||price<=0||!timestamp)return null;
	return {symbol,price,change:0,changePercent:0,previousClose:null,...timestamp,source:'Massive'};
}

async function quoteFrankfurter(symbol:string,apiUrl='https://api.frankfurter.app'):Promise<FreeQuote|null>{
	const raw = symbol.toUpperCase().replace(/[^A-Z]/g, '');
	let base = '';
	let quote = 'USD';
	if (raw.length === 6 && FX_BASES.has(raw.slice(0, 3))) {
		base = raw.slice(0, 3); quote = raw.slice(3, 6);
	} else if (raw === 'EURGBP') {
		base = 'EUR'; quote = 'GBP';
	} else if (FX_BASES.has(raw) || raw.endsWith('USD')) {
		base = raw.replace('USD', ''); quote = 'USD';
	} else return null;
	if (!FX_BASES.has(base)) return null;
	const isV2=apiUrl.endsWith('/v2');
	const endpoint=new URL(isV2?'rates':'latest',`${apiUrl.replace(/\/+$/,'')}/`);
	if(isV2){
		endpoint.searchParams.set('base',base);
		endpoint.searchParams.set('quotes',quote);
	}else{
		endpoint.searchParams.set('from',base);
		endpoint.searchParams.set('to',quote);
	}
	const data=await fetchJson(endpoint.toString()) as
		| {rates?:Record<string,number>;date?:string}
		| Array<{base?:string;quote?:string;rate?:number;date?:string}>
		|null;
	const row=Array.isArray(data)?data.find(item=>item.base===base&&item.quote===quote):undefined;
	const rate=Array.isArray(data)?row?.rate:data?.rates?.[quote];
	const timestamp=dateOnlyTimestamp(Array.isArray(data)?row?.date:data?.date);
	if (!Number.isFinite(rate) || !rate || rate <= 0||!timestamp) return null;
	return {
		symbol, price: rate, previousClose: null, change: 0, changePercent: 0,
		...timestamp,source: 'Frankfurter',dataStatus:'DELAYED',
	};
}

async function quoteYahoo(symbol: string): Promise<FreeQuote | null> {
	const key = normalizeSymbol(symbol);
	const yahoo = YAHOO_ALIASES[key] || YAHOO_ALIASES[symbol.toUpperCase()] ||
		(key.length===6&&FX_BASES.has(key.slice(0,3))&&FX_BASES.has(key.slice(3))
			?`${key}=X`
			:symbol.includes('^')||symbol.includes('=')?symbol:symbol.toUpperCase());
	const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(yahoo)}?interval=5m&range=1d`;
	const data = (await fetchJson(url)) as {
		chart?: {result?: Array<{
			meta?: {regularMarketPrice?: number; regularMarketTime?: number; chartPreviousClose?: number; previousClose?: number};
			indicators?: {quote?: Array<{close?: Array<number | null>}>};
		}>};
	} | null;
	const result = data?.chart?.result?.[0];
	const meta = result?.meta;
	const price = meta?.regularMarketPrice;
	const timestamp=quoteTimestamp(meta?.regularMarketTime,1_000);
	if (!Number.isFinite(price) || !price || price <= 0||!timestamp) return null;
	const previousClose = meta?.chartPreviousClose ?? meta?.previousClose ?? null;
	const change = previousClose != null ? price - previousClose : 0;
	const changePercent = previousClose ? (change / previousClose) * 100 : 0;
	const closes = (result?.indicators?.quote?.[0]?.close || []).filter((v): v is number => typeof v === 'number');
	return {
		symbol, price,
		previousClose: Number.isFinite(previousClose as number) ? previousClose : null,
		change, changePercent,...timestamp,
		source: 'Yahoo Finance',sparkline: closes.slice(-24),
	};
}

async function quoteStooq(symbol: string): Promise<FreeQuote | null> {
	const key = normalizeSymbol(symbol);
	const stooq = STOOQ_ALIASES[key] || STOOQ_ALIASES[symbol.toUpperCase()];
	if (!stooq) return null;
	const text = (await fetchJson(`https://stooq.com/q/l/?s=${encodeURIComponent(stooq)}&f=sd2t2ohlcv&h&e=csv`)) as string | null;
	if (!text || typeof text !== 'string') return null;
	const lines = text.trim().split(/\r?\n/);
	if (lines.length < 2) return null;
	const cols = lines[1].split(',');
	const timestamp=dateOnlyTimestamp(cols[1]?.replace(/^(\d{4})(\d{2})(\d{2})$/,'$1-$2-$3'));
	const close = Number(cols[6]);
	if (!timestamp||!Number.isFinite(close) || close <= 0) return null;
	const open = Number(cols[3]);
	const change = Number.isFinite(open) ? close - open : 0;
	const changePercent = open ? (change / open) * 100 : 0;
	return {
		symbol, price: close, previousClose: Number.isFinite(open) ? open : null,
		change, changePercent,...timestamp,source: 'Stooq',dataStatus:'DELAYED',
	};
}

export async function getFreeMarketQuote(symbol:string,providers:FreeMarketProviderConfig={}):Promise<FreeQuote|null>{
	const canonicalSymbol=canonicalFreeQuoteSymbol(symbol);
	const providerScope=createHash('sha256').update([
		providers.binanceApiKey||'',
		providers.coingeckoApiKey||'',
		providers.coinMarketCapApiKey||'',
		providers.massiveApiKey||'',
		providers.massiveApiBaseUrl||'',
		providers.frankfurterApiUrl||'',
	].join('\0')).digest('hex');
	const cacheKey=`${providerScope}:${canonicalSymbol}`;
	const cached=freeQuoteCache.get(cacheKey);
	const cacheAge=cached?Date.now()-cached.cachedAt:Infinity;
	if(cached&&cacheAge<=FREE_QUOTE_CACHE_TTL_MS){
		const quoteAge=Date.now()-Date.parse(cached.quote.updatedAt);
		const isStale=cached.quote.isStale||!Number.isFinite(quoteAge)||quoteAge < -5_000||quoteAge>MAX_QUOTE_AGE_MS;
		const dataStatus:NonNullable<FreeQuote['dataStatus']>=isStale
			?'STALE'
			:cached.quote.dataStatus==='DELAYED'||quoteAge>60_000
				?'DELAYED'
				:'CACHED';
		return {
			...cached.quote,symbol,isStale,dataStatus,
			...(isStale?{staleReason:cached.quote.staleReason||'Cached quote is older than five minutes or has an invalid timestamp.'}:{}),
		};
	}
	const pending=pendingFreeQuoteRequests.get(cacheKey);
	if(pending)return pending.then(quote=>quote?{...quote,symbol}:null);
	const request=fetchFreeMarketQuote(canonicalSymbol,providers).then(quote=>{
		if(!quote)return null;
		const age=Date.now()-Date.parse(quote.updatedAt);
		const isStale=quote.isStale||!Number.isFinite(age)||age < -5_000||age>MAX_QUOTE_AGE_MS;
		const dataStatus:NonNullable<FreeQuote['dataStatus']>=isStale
			?'STALE'
			:quote.dataStatus==='DELAYED'||age>60_000
				?'DELAYED'
				:quote.dataStatus==='CACHED'
					?'CACHED'
					:'LIVE';
		return {
			...quote,
			isStale,
			dataStatus,
			...(isStale?{staleReason:quote.staleReason||'Provider quote is older than five minutes or has an invalid timestamp.'}:{}),
		};
	});
	pendingFreeQuoteRequests.set(cacheKey,request);
	try{
		const quote=await request;
		if(quote){
			freeQuoteCache.delete(cacheKey);
			freeQuoteCache.set(cacheKey,{quote,cachedAt:Date.now()});
			if(freeQuoteCache.size>FREE_QUOTE_CACHE_MAX_ENTRIES){
				const oldest=freeQuoteCache.keys().next().value;
				if(oldest!==undefined)freeQuoteCache.delete(oldest);
			}
			return {...quote,symbol};
		}
		if(cached){
			return {
				...cached.quote,symbol,isStale:true,dataStatus:'STALE',
				staleReason:'Provider refresh failed; showing the last cached quote.',
			};
		}
		return null;
	}finally{
		if(pendingFreeQuoteRequests.get(cacheKey)===request)pendingFreeQuoteRequests.delete(cacheKey);
	}
}

function canonicalFreeQuoteSymbol(symbol:string){
	const normalized=normalizeSymbol(symbol);
	if(normalized.endsWith('USD')&&CRYPTO_COINGECKO[normalized.slice(0,-3)]){
		return normalized.slice(0,-3);
	}
	return normalized;
}

async function fetchFreeMarketQuote(symbol:string,providers:FreeMarketProviderConfig={}):Promise<FreeQuote|null>{
	const normalized=normalizeSymbol(symbol);
	const isForexSymbol=normalized.length===6&&FX_BASES.has(normalized.slice(0,3))&&FX_BASES.has(normalized.slice(3));
	const attempts=isForexSymbol?[
		()=>quoteYahoo(symbol),
		()=>quoteFrankfurter(symbol,providers.frankfurterApiUrl),
	]:[
		()=>quoteBinance(symbol,providers.binanceApiKey),
		()=>quoteCoinGecko(symbol,providers.coingeckoApiKey),
		()=>quoteCoinMarketCap(symbol,providers.coinMarketCapApiKey),
		()=>quoteMassive(symbol,providers.massiveApiKey,providers.massiveApiBaseUrl),
		()=>quoteFrankfurter(symbol,providers.frankfurterApiUrl),
		()=>quoteYahoo(symbol),
		()=>quoteStooq(symbol),
	];
	let staleQuote:FreeQuote|null=null;
	for (const attempt of attempts) {
		try {
			const quote = await attempt();
			if(!quote)continue;
			if(!quote.isStale)return quote;
			if(!staleQuote||Date.parse(quote.updatedAt)>Date.parse(staleQuote.updatedAt))staleQuote=quote;
		} catch { /* next */ }
	}
	return staleQuote;
}

export async function getFreeMarketQuotes(symbols:string[],providers:FreeMarketProviderConfig={}):Promise<Map<string,FreeQuote>>{
	const unique = [...new Set(symbols.map(s => s.trim()).filter(Boolean))];
	const result = new Map<string, FreeQuote>();
	const concurrency = 4;
	for (let i = 0; i < unique.length; i += concurrency) {
		const slice = unique.slice(i, i + concurrency);
		const quotes=await Promise.all(slice.map(symbol=>getFreeMarketQuote(symbol,providers)));
		slice.forEach((symbol, index) => {
			const quote = quotes[index];
			if (quote) result.set(symbol, quote);
		});
	}
	return result;
}

export async function getFreeMarketHistory(symbol: string, range = '1mo'): Promise<FreeCandle[]> {
	const key = normalizeSymbol(symbol);
	const yahoo = YAHOO_ALIASES[key] || YAHOO_ALIASES[symbol.toUpperCase()] || symbol;
	const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(yahoo)}?interval=1d&range=${encodeURIComponent(range)}`;
	const data = (await fetchJson(url, 4_000)) as {
		chart?: {result?: Array<{
			timestamp?: number[];
			indicators?: {quote?: Array<{open?: Array<number | null>; high?: Array<number | null>; low?: Array<number | null>; close?: Array<number | null>; volume?: Array<number | null>}>};
		}>};
	} | null;
	const result = data?.chart?.result?.[0];
	const times = result?.timestamp || [];
	const q = result?.indicators?.quote?.[0];
	if (!times.length || !q) return [];
	const candles: FreeCandle[] = [];
	for (let i = 0; i < times.length; i++) {
		const open = q.open?.[i]; const high = q.high?.[i]; const low = q.low?.[i]; const close = q.close?.[i];
		if ([open, high, low, close].some(v => !Number.isFinite(v as number))) continue;
		candles.push({
			time: times[i], open: open as number, high: high as number, low: low as number, close: close as number,
			volume: Number.isFinite(q.volume?.[i] as number) ? (q.volume?.[i] as number) : null,
		});
	}
	return candles;
}

export async function getFreeMarketCryptoHistory(
	symbol:string,
	range='1mo',
	providers:Pick<FreeMarketProviderConfig,'coingeckoApiKey'>={},
):Promise<FreeCandle[]>{
	const days=COINGECKO_HISTORY_DAYS[range];
	if(!days)return [];
	const id=await resolveCoinGeckoId(symbol,providers.coingeckoApiKey);
	if(!id)return [];
	const data=await requestCoinGeckoJson(
		`/coins/${encodeURIComponent(id)}/ohlc?vs_currency=usd&days=${days}`,
		providers.coingeckoApiKey,
		12_000,
	);
	if(!Array.isArray(data))return [];
	return data.flatMap(row=>{
		if(!Array.isArray(row)||row.length<5)return [];
		const [timestamp,open,high,low,close]=row;
		if(![timestamp,open,high,low,close].every(value=>typeof value==='number'&&Number.isFinite(value))||timestamp<=0||open<=0||high<=0||low<=0||close<=0)return [];
		return [{time:Math.floor(timestamp/1000),open,high,low,close,volume:null}];
	}).sort((left,right)=>left.time-right.time);
}

export type FreeMarketProviderProbe={
	source:string;
	sampleSymbol:string;
	status:'HEALTHY'|'STALE'|'FAILING'|'NOT_CONFIGURED';
	configured:boolean;
	available:boolean;
	responseTimeMs:number;
	lastSuccessfulUpdateAt:string|null;
	freshness:'CURRENT'|'STALE'|'UNKNOWN';
	feedType:'LIVE'|'DELAYED'|'UNAVAILABLE';
	rateLimitStatus:'CLEAR'|'RATE_LIMITED'|'COOLDOWN'|'UNKNOWN'|'NOT_APPLICABLE';
	checkedAt:string;
	reason?:'NO_FRESH_QUOTE'|'PROBE_FAILED';
	errorCode?:string;
	httpStatus?:number|null;
};

const FREE_PROVIDER_PROBE_CACHE_MS=15_000;
let freeProviderProbeCache:{key:string;expiresAt:number;value:FreeMarketProviderProbe[]}|null=null;
let pendingFreeProviderProbe:{key:string;promise:Promise<FreeMarketProviderProbe[]>}|null=null;

export async function probeFreeMarketProviders(
	providers:FreeMarketProviderConfig={},
): Promise<FreeMarketProviderProbe[]> {
	const cacheKey=createHash('sha256').update(JSON.stringify(providers)).digest('hex');
	if(freeProviderProbeCache?.key===cacheKey&&freeProviderProbeCache.expiresAt>Date.now()){
		return freeProviderProbeCache.value.map(provider=>({...provider}));
	}
	if(pendingFreeProviderProbe?.key===cacheKey)return pendingFreeProviderProbe.promise;
	const probes:Array<{
		source:string;symbol:string;configured:boolean;run:()=>Promise<FreeQuote|null>;
		rateLimitStatus:(hasQuote:boolean)=>FreeMarketProviderProbe['rateLimitStatus'];
		diagnostic?:()=>{errorCode:string|null;httpStatus:number|null};
	}>= [
		{
			source:'Binance',symbol:'BTC/USDT',configured:true,run:()=>quoteBinance('BTCUSDT',providers.binanceApiKey),
			rateLimitStatus:hasQuote=>freeProviderRateLimitStatus(BINANCE_PUBLIC_API_BASE_URL,providers.binanceApiKey?{'X-MBX-APIKEY':providers.binanceApiKey}:{},hasQuote),
		},
		{
			source:'CoinGecko',symbol:'ETH',configured:true,run:()=>quoteCoinGecko('ETH',providers.coingeckoApiKey),
			rateLimitStatus:hasQuote=>freeProviderRateLimitStatus(COINGECKO_BASE_URL,coinGeckoHeaders(providers.coingeckoApiKey),hasQuote),
		},
		{
			source:'CoinMarketCap',symbol:'ETH',configured:Boolean(providers.coinMarketCapApiKey),run:()=>quoteCoinMarketCap('ETH',providers.coinMarketCapApiKey),
			rateLimitStatus:hasQuote=>freeProviderRateLimitStatus('https://pro-api.coinmarketcap.com',{
				...(providers.coinMarketCapApiKey?{'X-CMC_PRO_API_KEY':providers.coinMarketCapApiKey}:{}),
			},hasQuote),
		},
		{
			source:'Massive',symbol:'AAPL',configured:Boolean(providers.massiveApiKey),
			rateLimitStatus:hasQuote=>{
				const diagnostic=getMassiveProviderDiagnostic(providers.massiveApiKey,providers.massiveApiBaseUrl);
				return diagnostic.errorCode==='RATE_LIMITED'?'RATE_LIMITED'
					:diagnostic.status==='NOT_CHECKED'&&!hasQuote?'UNKNOWN':'CLEAR';
			},
			run:async()=>{
				if(!providers.massiveApiKey)return null;
				const book=await topOfBookMassive('AAPL',providers.massiveApiKey,providers.massiveApiBaseUrl);
				if(!book)return null;
				return {
					symbol:'AAPL',price:(book.bid+book.ask)/2,updatedAt:book.updatedAt,
					source:'Massive',isStale:book.isStale,
				};
			},
			diagnostic:()=>{
				const diagnostic=getMassiveProviderDiagnostic(providers.massiveApiKey,providers.massiveApiBaseUrl);
				return {errorCode:diagnostic.errorCode,httpStatus:diagnostic.httpStatus};
			},
		},
		{
			source:'Frankfurter',symbol:'EURUSD',configured:true,run:()=>quoteFrankfurter('EURUSD',providers.frankfurterApiUrl),
			rateLimitStatus:hasQuote=>freeProviderRateLimitStatus(providers.frankfurterApiUrl||'https://api.frankfurter.app',{},hasQuote),
		},
		{
			source:'Yahoo Finance',symbol:'SPX',configured:true,run:()=>quoteYahoo('SPX'),
			rateLimitStatus:hasQuote=>freeProviderRateLimitStatus('https://query1.finance.yahoo.com',{},hasQuote),
		},
		{
			source:'Stooq',symbol:'AAPL',configured:true,run:()=>quoteStooq('AAPL'),
			rateLimitStatus:hasQuote=>freeProviderRateLimitStatus('https://stooq.com',{},hasQuote),
		},
	];
	const pending=Promise.all(probes.map(async probe=>{
		const startedAt=performance.now();
		const checkedAt=new Date().toISOString();
		try{
			if(!probe.configured){
				return {
					source:probe.source,sampleSymbol:probe.symbol,status:'NOT_CONFIGURED' as const,configured:false,
					available:false,responseTimeMs:0,lastSuccessfulUpdateAt:null,freshness:'UNKNOWN' as const,
					feedType:'UNAVAILABLE' as const,rateLimitStatus:'NOT_APPLICABLE' as const,checkedAt,
				};
			}
			const quote=await probe.run();
			const observedAt=quote?Date.parse(quote.updatedAt):NaN;
			const stale=!quote||quote.isStale||!Number.isFinite(observedAt)||
				Date.now()-observedAt>MAX_QUOTE_AGE_MS||observedAt>Date.now()+5_000;
			const diagnostic=probe.diagnostic?.();
			return {
				source:probe.source,sampleSymbol:probe.symbol,configured:true,
				status:!quote?'FAILING' as const:stale?'STALE' as const:'HEALTHY' as const,
				available:!!quote,responseTimeMs:Math.round(performance.now()-startedAt),
				lastSuccessfulUpdateAt:quote?.updatedAt??null,
				freshness:!quote?'UNKNOWN' as const:stale?'STALE' as const:'CURRENT' as const,
				feedType:!quote?'UNAVAILABLE' as const:stale?'DELAYED' as const:'LIVE' as const,
				rateLimitStatus:probe.rateLimitStatus(!!quote),
				checkedAt,...(!quote?{reason:'NO_FRESH_QUOTE' as const}:{}),
				...(diagnostic?.errorCode?{errorCode:diagnostic.errorCode}:{}),
				...(diagnostic?{httpStatus:diagnostic.httpStatus}:{}),
			};
		}catch{
			return {
				source:probe.source,sampleSymbol:probe.symbol,configured:probe.configured,
				status:probe.configured?'FAILING' as const:'NOT_CONFIGURED' as const,
				available:false,responseTimeMs:Math.round(performance.now()-startedAt),
				lastSuccessfulUpdateAt:null,freshness:'UNKNOWN' as const,feedType:'UNAVAILABLE' as const,checkedAt,
				rateLimitStatus:probe.rateLimitStatus(false),reason:'PROBE_FAILED' as const,
			};
		}
	}));
	const pendingRecord={key:cacheKey,promise:pending};
	pendingFreeProviderProbe=pendingRecord;
	try{
		const result=await pending;
		freeProviderProbeCache={key:cacheKey,expiresAt:Date.now()+FREE_PROVIDER_PROBE_CACHE_MS,value:result};
		return result.map(provider=>({...provider}));
	}finally{
		if(pendingFreeProviderProbe===pendingRecord)pendingFreeProviderProbe=null;
	}
}
