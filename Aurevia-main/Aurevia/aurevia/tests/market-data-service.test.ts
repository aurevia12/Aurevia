import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest';

const mocks=vi.hoisted(()=>({
	getQuote:vi.fn(),
	isQuoteConsistent:vi.fn(),
	getHistory:vi.fn(),
	getSearch:vi.fn(),
	getIndicator:vi.fn(),
	getFreeCryptoHistory:vi.fn(),
	getFreeHistory:vi.fn(),
}));

vi.mock('@/lib/market-data/provider-manager',()=>({
	getConfiguredMarketQuote:mocks.getQuote,
	getConfiguredMarketHistory:mocks.getHistory,
	getConfiguredMarketSearch:mocks.getSearch,
	getConfiguredMarketIndicator:mocks.getIndicator,
	isMarketQuoteConsistent:mocks.isQuoteConsistent,
}));
vi.mock('@/lib/free-market-quotes',()=>({
	getFreeMarketQuote:vi.fn().mockResolvedValue(null),
	getFreeMarketHistory:mocks.getFreeHistory,
	getFreeMarketCryptoHistory:mocks.getFreeCryptoHistory,
}));
import {DEFAULT_WATCHLIST,MarketDataError,getMarketAssetForTradingSymbol,isExternalMarketDataSource,isMarketExecutionQuoteSource,isRealOrderQuoteSource} from '@/lib/live-market';
import {getMarketHistoryWithFallback,getMarketIndicator,getMarketQuoteWithFallback,searchMarketSymbols} from '@/lib/market-data-service';

const asset={id:'AAPL',ticker:'AAPL',name:'Apple Inc.',type:'STOCK' as const,currency:'USD'};
const providers={twelveDataApiKey:'test-key',twelveDataBaseUrl:'https://api.twelvedata.com',productionLicenseConfirmed:true};

beforeEach(()=>{
	vi.clearAllMocks();
	mocks.getQuote.mockResolvedValue({
		asset,price:200,change:1,changePercent:0.5,updatedAt:new Date().toISOString(),source:'Twelve Data',
	});
	mocks.isQuoteConsistent.mockReturnValue(true);
	mocks.getHistory.mockResolvedValue({
		source:'Twelve Data',candles:[{time:1_800_000_000,open:199,high:201,low:198,close:200,volume:10}],
	});
	mocks.getSearch.mockResolvedValue([{symbol:'AAPL',name:'Apple Inc.'}]);
	mocks.getIndicator.mockResolvedValue({values:[{datetime:'2026-11-05',rsi:'55.3'}]});
	mocks.getFreeCryptoHistory.mockResolvedValue([]);
	mocks.getFreeHistory.mockResolvedValue([]);
});

afterEach(()=>vi.useRealTimers());

describe('market-data service provider boundaries',()=>{
	it('keeps stale provider quotes labeled stale and rejects invalid timestamps',async()=>{
		mocks.getQuote.mockResolvedValueOnce({
			asset,price:200,change:1,changePercent:0.5,updatedAt:new Date(Date.now()-6*60_000).toISOString(),source:'Twelve Data',
		});
		await expect(getMarketQuoteWithFallback(asset,providers)).resolves.toMatchObject({source:'Twelve Data',isStale:true});
		mocks.getQuote.mockResolvedValueOnce({asset,price:200,updatedAt:'not-a-timestamp',source:'Twelve Data'});
		await expect(getMarketQuoteWithFallback(asset,providers)).rejects.toBeInstanceOf(MarketDataError);
	});

	it('preserves a provider stale marker even when its timestamp is recent',async()=>{
		mocks.getQuote.mockResolvedValueOnce({
			asset,price:200,change:1,changePercent:0.5,updatedAt:new Date().toISOString(),
			source:'Twelve Data',isStale:true,staleReason:'Provider delayed quote',
		});
		await expect(getMarketQuoteWithFallback(asset,providers)).resolves.toMatchObject({
			source:'Twelve Data',isStale:true,staleReason:'Provider delayed quote',
		});
	});

	it('uses a fresh free quote when a configured provider only returns stale data',async()=>{
		mocks.getQuote.mockResolvedValueOnce({
			asset,price:200,change:1,changePercent:0.5,updatedAt:new Date(Date.now()-6*60_000).toISOString(),source:'Finnhub',
		});
		const freeQuotes=await import('@/lib/free-market-quotes');
		vi.mocked(freeQuotes.getFreeMarketQuote).mockResolvedValueOnce({
			symbol:'AAPL',price:203,previousClose:200,change:3,changePercent:1.5,
			updatedAt:new Date().toISOString(),source:'Yahoo Finance',isStale:false,
		});

		await expect(getMarketQuoteWithFallback(asset,providers)).resolves.toMatchObject({
			price:203,source:'Yahoo Finance',isStale:false,
		});
	});

	it('rejects a fresh free-provider quote that materially disagrees with the last provider quote',async()=>{
		mocks.getQuote.mockResolvedValueOnce({
			asset,price:200,change:1,changePercent:0.5,updatedAt:new Date(Date.now()-6*60_000).toISOString(),source:'Twelve Data',
		});
		mocks.isQuoteConsistent.mockReturnValue(false);
		const freeQuotes=await import('@/lib/free-market-quotes');
		vi.mocked(freeQuotes.getFreeMarketQuote).mockResolvedValueOnce({
			symbol:'AAPL',price:203,previousClose:200,change:3,changePercent:1.5,
			updatedAt:new Date().toISOString(),source:'Yahoo Finance',isStale:false,
		});

		const result=await getMarketQuoteWithFallback(asset,providers);
		expect(mocks.isQuoteConsistent).toHaveBeenCalledWith(asset,expect.objectContaining({source:'Yahoo Finance'}));
		expect(result).toMatchObject({price:200,source:'Twelve Data',isStale:true});
	});

	it('rejects a provider response whose symbol does not match the requested asset',async()=>{
		mocks.getQuote.mockResolvedValueOnce(null);
		const freeQuotes=await import('@/lib/free-market-quotes');
		vi.mocked(freeQuotes.getFreeMarketQuote).mockResolvedValueOnce({
			symbol:'MSFT',price:203,previousClose:200,change:3,changePercent:1.5,
			updatedAt:new Date().toISOString(),source:'Yahoo Finance',isStale:false,
		});
		await expect(getMarketQuoteWithFallback(asset,providers)).rejects.toBeInstanceOf(MarketDataError);
	});

	it('reports unavailable when no external market provider has data',async()=>{
		await expect(getMarketQuoteWithFallback(asset,{twelveDataApiKey:'',twelveDataBaseUrl:'',productionLicenseConfirmed:false,finnhubApiKey:'',alphaVantageApiKey:'',fmpApiKey:''}))
			.rejects.toBeInstanceOf(MarketDataError);
		expect(mocks.getQuote).not.toHaveBeenCalled();
	});

	it('tries free external quotes when no configured provider key exists',async()=>{
		const freeQuotes=await import('@/lib/free-market-quotes');
		vi.mocked(freeQuotes.getFreeMarketQuote).mockResolvedValueOnce({
			symbol:'BTC',price:68_000,previousClose:67_000,change:1_000,changePercent:1.49,
			updatedAt:new Date().toISOString(),source:'Binance',isStale:false,
		});
		const bitcoin={id:'BTC',ticker:'BTC-USD',name:'Bitcoin USD',type:'CRYPTO' as const,currency:'USD'};
		const noProviders={
			binanceApiKey:'binance-test-key',coingeckoApiKey:'',coinMarketCapApiKey:'',massiveApiKey:'',
			frankfurterApiUrl:'https://api.frankfurter.app',
			twelveDataApiKey:'',twelveDataBaseUrl:'',productionLicenseConfirmed:false,
			finnhubApiKey:'',alphaVantageApiKey:'',fmpApiKey:'',
		};

		await expect(getMarketQuoteWithFallback(bitcoin,noProviders)).resolves.toMatchObject({
			asset:bitcoin,price:68_000,source:'Binance',isStale:false,
		});
		expect(freeQuotes.getFreeMarketQuote).toHaveBeenCalledWith('BTC',expect.objectContaining({binanceApiKey:'binance-test-key'}));
		expect(mocks.getQuote).not.toHaveBeenCalled();
	});

	it('does not manufacture quotes when configured and free providers return no data',async()=>{
		mocks.getQuote.mockResolvedValue(null);
		await expect(getMarketQuoteWithFallback(asset,providers)).rejects.toBeInstanceOf(MarketDataError);
	});

	it('times out a slow provider and reports market data unavailable',async()=>{
		vi.useFakeTimers();
		mocks.getQuote.mockReturnValue(new Promise(()=>{}));

		const pending=getMarketQuoteWithFallback(asset,providers);
		const unavailable=expect(pending).rejects.toBeInstanceOf(MarketDataError);
		await vi.advanceTimersByTimeAsync(1_500);

		await unavailable;
	});

	it('honors a shorter caller budget for non-execution display valuation',async()=>{
		vi.useFakeTimers();
		mocks.getQuote.mockReturnValue(new Promise(()=>{}));

		const pending=getMarketQuoteWithFallback(asset,providers,{maxWaitMs:50});
		const unavailable=expect(pending).rejects.toBeInstanceOf(MarketDataError);
		await vi.advanceTimersByTimeAsync(50);

		await unavailable;
	});

	it('tries a fresh external fallback when the configured provider times out',async()=>{
		vi.useFakeTimers();
		mocks.getQuote.mockReturnValue(new Promise(()=>{}));
		const freeQuotes=await import('@/lib/free-market-quotes');
		vi.mocked(freeQuotes.getFreeMarketQuote).mockResolvedValueOnce({
			symbol:'AAPL',price:203,previousClose:200,change:3,changePercent:1.5,
			updatedAt:new Date().toISOString(),source:'Yahoo Finance',isStale:false,
		});

		const pending=getMarketQuoteWithFallback(asset,providers);
		await vi.advanceTimersByTimeAsync(1_500);

		await expect(pending).resolves.toMatchObject({
			price:203,source:'Yahoo Finance',isStale:false,
		});
		expect(freeQuotes.getFreeMarketQuote).toHaveBeenCalledWith('AAPL',expect.any(Object));
	});

	it('maps enabled ETH and EUR/USD trading instruments into the shared market catalogue',()=>{
		expect(getMarketAssetForTradingSymbol('ETH/USD')).toMatchObject({id:'ETH',type:'CRYPTO'});
		expect(getMarketAssetForTradingSymbol('EUR/USD')).toMatchObject({id:'EURUSD',type:'FOREX'});
		expect(DEFAULT_WATCHLIST).toContain('ETH');
		expect(DEFAULT_WATCHLIST).toContain('EURUSD');
	});

	it('accepts only external market-data sources for execution and display quotes',()=>{
		expect(isMarketExecutionQuoteSource('Finnhub')).toBe(true);
		expect(isMarketExecutionQuoteSource('CoinGecko')).toBe(true);
		expect(isMarketExecutionQuoteSource('CoinMarketCap')).toBe(true);
		expect(isMarketExecutionQuoteSource('Massive')).toBe(true);
		expect(isMarketExecutionQuoteSource('Aurevia Internal')).toBe(false);
		expect(isExternalMarketDataSource('Binance')).toBe(true);
		expect(isExternalMarketDataSource('Frankfurter')).toBe(true);
		expect(isRealOrderQuoteSource('Finnhub')).toBe(true);
		expect(isRealOrderQuoteSource('CoinGecko')).toBe(true);
		expect(isRealOrderQuoteSource('CoinMarketCap')).toBe(true);
		expect(isRealOrderQuoteSource('Massive')).toBe(true);
		expect(isRealOrderQuoteSource('Aurevia Internal')).toBe(false);
	});

	it('returns provider history, symbol search, and indicator data without local simulation fallback',async()=>{
		await expect(getMarketHistoryWithFallback(asset,'1d',providers)).resolves.toMatchObject({
			source:'Twelve Data',quote:null,timeframe:'1d',interval:'1d',
			candles:[expect.objectContaining({close:200})],
		});
		await expect(searchMarketSymbols('Apple',10,providers)).resolves.toEqual({
			results:[{symbol:'AAPL',name:'Apple Inc.'}],source:'Twelve Data',
		});
		await expect(getMarketIndicator('AAPL','rsi','1d',50,providers)).resolves.toMatchObject({values:[expect.objectContaining({rsi:'55.3'})]});
	});

	it('keeps catalogue search local but rejects missing provider indicators',async()=>{
		mocks.getSearch.mockResolvedValue(null);
		mocks.getIndicator.mockResolvedValue(null);
		await expect(searchMarketSymbols('Apple',10,providers)).resolves.toMatchObject({
			source:'Aurevia Internal',results:[expect.objectContaining({symbol:'AAPL',name:'Apple Inc.'})],
		});
		await expect(getMarketIndicator('AAPL','ema','1d',5,providers)).rejects.toBeInstanceOf(MarketDataError);
	});

	it('rejects missing authoritative history instead of substituting free or generated candles',async()=>{
		mocks.getHistory.mockResolvedValue(null);
		await expect(getMarketHistoryWithFallback(asset,'1d',providers)).rejects.toBeInstanceOf(MarketDataError);
		expect(mocks.getFreeHistory).not.toHaveBeenCalled();
		expect(mocks.getFreeCryptoHistory).not.toHaveBeenCalled();
	});

	it('accepts explicitly stale external history but rejects internal candle sources',async()=>{
		mocks.getHistory.mockResolvedValueOnce({
			candles:[{time:1_800_000_000,open:199,high:201,low:198,close:200,volume:10}],
			source:'Finnhub',exchange:'PROVIDER_DEFAULT',isStale:true,
			staleReason:'Provider outage',
		});
		await expect(getMarketHistoryWithFallback(asset,'1d',providers)).resolves.toMatchObject({
			source:'Finnhub',exchange:'PROVIDER_DEFAULT',isStale:true,staleReason:'Provider outage',
		});
		mocks.getHistory.mockResolvedValueOnce({
			candles:[{time:1_800_000_000,open:199,high:201,low:198,close:200,volume:null}],
			source:'Aurevia Internal',exchange:'INTERNAL',isStale:false,
		});
		await expect(getMarketHistoryWithFallback(asset,'1d',providers)).rejects.toBeInstanceOf(MarketDataError);
	});

	it('reports both quote and candle data unavailable without external providers',async()=>{
		const noProviders={twelveDataApiKey:'',twelveDataBaseUrl:'',productionLicenseConfirmed:false,finnhubApiKey:'',alphaVantageApiKey:'',fmpApiKey:''};
		mocks.getHistory.mockResolvedValue(null);
		await expect(getMarketQuoteWithFallback(asset,noProviders)).rejects.toBeInstanceOf(MarketDataError);
		await expect(getMarketHistoryWithFallback(asset,'1d',noProviders)).rejects.toBeInstanceOf(MarketDataError);
		expect(mocks.getQuote).not.toHaveBeenCalled();
		expect(mocks.getHistory).toHaveBeenCalledOnce();
	});
});
