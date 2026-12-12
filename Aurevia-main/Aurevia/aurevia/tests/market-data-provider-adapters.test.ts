import {describe,expect,it,vi} from 'vitest';
import {AlphaVantageMarketProvider,FinancialModelingPrepMarketProvider,FinnhubMarketProvider,MassiveMarketProvider,TiingoMarketProvider,supportsMassiveHistoryAsset} from '@/lib/providers/fallback-market-data';
import {TwelveDataMarketProvider} from '@/lib/providers/twelve-data-market-data';

const asset={id:'AAPL',ticker:'AAPL',name:'Apple Inc.',type:'STOCK' as const,currency:'USD'};

describe('market-data provider adapters',()=>{
	it('normalizes Twelve Data quote and history responses without returning credentials',async()=>{
		const fetcher=vi.fn()
			.mockResolvedValueOnce(new Response(JSON.stringify({
				close:'192.5',previous_close:'190',change:'2.5',percent_change:'1.3158',timestamp:1793893800,datetime:'2026-11-05 10:30:00',
				open:'191',high:'193',low:'190',volume:'1000',
			}),{status:200}))
			.mockResolvedValueOnce(new Response(JSON.stringify({values:[{
				datetime:'2026-11-04',open:'190',high:'193',low:'189',close:'192.5',volume:'1000',
			}]}),{status:200}))
			.mockResolvedValueOnce(new Response(JSON.stringify({values:[{
				datetime:'2026-11-04',open:'190',high:'193',low:'189',close:'192.5',volume:'1000',
			}]}),{status:200}));
		const provider=new TwelveDataMarketProvider({apiKey:'twelve-test-secret',fetcher});

		await expect(provider.getQuote(asset)).resolves.toMatchObject({price:192.5,changePercent:1.3158,source:'Twelve Data'});
		await expect(provider.getHistory(asset,'2026-11-01','2026-11-05','1d')).resolves.toEqual([
			{time:expect.any(Number),open:190,high:193,low:189,close:192.5,volume:1000},
		]);
		await expect(provider.getHistory(asset,'2026-11-01','2026-11-05','4h')).resolves.toEqual([
			{time:expect.any(Number),open:190,high:193,low:189,close:192.5,volume:1000},
		]);
		expect(String(fetcher.mock.calls[0][0])).toContain('/quote?symbol=AAPL');
		expect(fetcher.mock.calls[0][1].headers.Authorization).toBe('apikey twelve-test-secret');
		expect(String(fetcher.mock.calls[0][0])).not.toContain('twelve-test-secret');
	});

	it('supports Twelve Data crypto quotes, symbol search, technical indicators, and market state',async()=>{
		const fetcher=vi.fn()
			.mockResolvedValueOnce(new Response(JSON.stringify({
				close:'67000',previous_close:'66000',change:'1000',percent_change:'1.51',timestamp:1793893800,
			}),{status:200}))
			.mockResolvedValueOnce(new Response(JSON.stringify({data:[{
				symbol:'AAPL',instrument_name:'Apple Inc.',exchange:'NASDAQ',instrument_type:'Common Stock',country:'United States',currency:'USD',
			}]}),{status:200}))
			.mockResolvedValueOnce(new Response(JSON.stringify({values:[{datetime:'2026-11-05',rsi:'55.3'}]}),{status:200}))
			.mockResolvedValueOnce(new Response(JSON.stringify({data:[{exchange:'NASDAQ',is_market_open:true}]}),{status:200}));
		const provider=new TwelveDataMarketProvider({apiKey:'twelve-test-secret',fetcher});
		const crypto={id:'BTC',ticker:'BTC-USD',name:'Bitcoin USD',type:'CRYPTO' as const,currency:'USD'};

		await expect(provider.getQuote(crypto)).resolves.toMatchObject({price:67000,source:'Twelve Data'});
		await expect(provider.search('Apple',10)).resolves.toEqual([expect.objectContaining({symbol:'AAPL',name:'Apple Inc.',exchange:'NASDAQ'})]);
		await expect(provider.getIndicator('AAPL','rsi','1d',50)).resolves.toMatchObject({values:[expect.objectContaining({rsi:'55.3'})]});
		await expect(provider.getMarketState()).resolves.toEqual([{exchange:'NASDAQ',is_market_open:true}]);
		expect(String(fetcher.mock.calls[0][0])).toContain('symbol=BTC%2FUSD');
		expect(String(fetcher.mock.calls[1][0])).toContain('/symbol_search?');
		expect(String(fetcher.mock.calls[2][0])).toContain('/rsi?');
		expect(String(fetcher.mock.calls[3][0])).toContain('/market_state');
	});

	it('maps invalid credentials and rate limits to sanitized provider errors without retrying rate limits',async()=>{
		const unauthorized=new TwelveDataMarketProvider({
			apiKey:'never-log-this-key',
			fetcher:vi.fn().mockResolvedValue(new Response(JSON.stringify({code:401,status:'error',message:'invalid api key'}),{status:200})),
		});
		await expect(unauthorized.getQuote(asset)).rejects.toMatchObject({code:'AUTHENTICATION_FAILED',status:401});
		await expect(unauthorized.getQuote(asset)).rejects.toThrow('Twelve Data market-data request failed.');

		const rateLimitedFetcher=vi.fn(async()=>new Response(JSON.stringify({
			code:429,status:'error',message:'Rate limit exceeded',
		}),{status:200}));
		const rateLimited=new TwelveDataMarketProvider({apiKey:'rate-limit-test-key',fetcher:rateLimitedFetcher});
		await expect(rateLimited.getQuote(asset)).rejects.toMatchObject({code:'RATE_LIMITED',status:429});
		expect(rateLimitedFetcher).toHaveBeenCalledOnce();
	});

	it('rejects unavailable symbols without fabricating a quote',async()=>{
		const provider=new TwelveDataMarketProvider({
			apiKey:'unavailable-symbol-test-key',
			fetcher:vi.fn().mockResolvedValue(new Response(JSON.stringify({
				code:404,status:'error',message:'No data found for the symbol',
			}),{status:200})),
		});

		await expect(provider.getQuote(asset)).rejects.toMatchObject({code:'PROVIDER_REJECTED',status:404});
	});

	it('rejects non-positive Twelve Data quote prices',async()=>{
		const provider=new TwelveDataMarketProvider({
			apiKey:'invalid-price-test-key',
			fetcher:vi.fn().mockResolvedValue(new Response(JSON.stringify({
				close:'0',previous_close:'190',change:'-190',percent_change:'-100',timestamp:Math.floor(Date.now()/1000),
			}),{status:200})),
		});

		await expect(provider.getQuote(asset)).rejects.toThrow('Twelve Data quote has no valid price.');
	});

	it('rejects future-dated quotes and candles',async()=>{
		const futureQuote=new TwelveDataMarketProvider({
			apiKey:'twelve-test-secret',
			fetcher:vi.fn().mockResolvedValue(new Response(JSON.stringify({
				close:'192.5',previous_close:'190',change:'2.5',percent_change:'1.3158',timestamp:Math.floor(Date.now()/1000)+60,
			}),{status:200})),
		});
		await expect(futureQuote.getQuote(asset)).rejects.toThrow('future provider timestamp');

		const futureDate=new Date(Date.now()+60_000).toISOString();
		const futureHistory=new TwelveDataMarketProvider({
			apiKey:'twelve-test-secret',
			fetcher:vi.fn().mockResolvedValue(new Response(JSON.stringify({values:[{
				datetime:futureDate,open:'190',high:'193',low:'189',close:'192.5',volume:'1000',
			}]}),{status:200})),
		});
		await expect(futureHistory.getHistory(asset,'2026-11-01','2026-11-05','1d')).rejects.toThrow('future provider timestamps');
	});

	it('normalizes Finnhub quotes and candles while keeping its key out of the URL',async()=>{
		const key='finnhub-test-secret';
		const timestamp=Math.floor((Date.now()-60_000)/1000);
		const fetcher=vi.fn()
			.mockResolvedValueOnce(new Response(JSON.stringify({
				c:192.5,d:2.5,dp:1.3158,pc:190,o:191,h:193,l:190,t:1793893800,
			}),{status:200}))
			.mockResolvedValueOnce(new Response(JSON.stringify({
				s:'ok',t:[timestamp],o:[190],h:[193],l:[189],c:[192.5],v:[1000],
			}),{status:200}));
		const provider=new FinnhubMarketProvider({apiKey:key,fetcher});

		await expect(provider.getQuote(asset)).resolves.toMatchObject({price:192.5,source:'Finnhub'});
		await expect(provider.getHistory(asset,'2026-11-01','2026-11-05','1d')).resolves.toEqual([
			{time:timestamp,open:190,high:193,low:189,close:192.5,volume:1000},
		]);
		expect(String(fetcher.mock.calls[0][0])).not.toContain(key);
		expect(fetcher.mock.calls[0][1]?.headers).toMatchObject({'X-Finnhub-Token':key});
	});

	it('normalizes Tiingo IEX quotes and keeps its token out of the request URL',async()=>{
		const key='tiingo-test-secret';
		const fetcher=vi.fn().mockResolvedValue(new Response(JSON.stringify([{
			ticker:'AAPL',timestamp:new Date().toISOString(),quoteTimestamp:new Date().toISOString(),
			last:192.5,prevClose:190,open:191,high:193,low:190,volume:1000,bidPrice:192.4,askPrice:192.6,
		}]),{status:200}));
		const provider=new TiingoMarketProvider({apiKey:key,fetcher});

		await expect(provider.getQuote(asset)).resolves.toMatchObject({
			price:192.5,bid:192.4,ask:192.6,providerFeed:'IEX',change:2.5,source:'Tiingo',
		});
		expect(String(fetcher.mock.calls[0][0])).toBe('https://api.tiingo.com/iex/AAPL');
		expect(String(fetcher.mock.calls[0][0])).not.toContain(key);
		expect(fetcher.mock.calls[0][1]?.headers).toMatchObject({Authorization:`Token ${key}`});
	});

	it('rejects Tiingo symbol mismatches and invalid top-of-book values',async()=>{
		const mismatch=new TiingoMarketProvider({apiKey:'tiingo-test-secret',fetcher:vi.fn().mockResolvedValue(
			new Response(JSON.stringify([{ticker:'MSFT',timestamp:new Date().toISOString(),last:192.5,prevClose:190}]),{status:200}),
		)});
		await expect(mismatch.getQuote(asset)).rejects.toMatchObject({code:'INSTRUMENT_MISMATCH'});

		const invalidBook=new TiingoMarketProvider({apiKey:'tiingo-test-secret',fetcher:vi.fn().mockResolvedValue(
			new Response(JSON.stringify([{
				ticker:'AAPL',timestamp:new Date().toISOString(),last:192.5,prevClose:190,bidPrice:193,askPrice:192,
			}]),{status:200}),
		)});
		await expect(invalidBook.getQuote(asset)).rejects.toMatchObject({code:'INVALID_PROVIDER_RESPONSE'});
	});

	it('rejects Tiingo quotes without a valid provider timestamp',async()=>{
		const provider=new TiingoMarketProvider({apiKey:'tiingo-test-secret',fetcher:vi.fn().mockResolvedValue(
			new Response(JSON.stringify([{
				ticker:'AAPL',timestamp:'not-a-timestamp',last:192.5,prevClose:190,bidPrice:192.4,askPrice:192.6,
			}]),{status:200}),
		)});
		await expect(provider.getQuote(asset)).rejects.toThrow('valid data timestamp');
	});

	it('normalizes Financial Modeling Prep historical candles and symbol reference results',async()=>{
		const fetcher=vi.fn()
			.mockResolvedValueOnce(new Response(JSON.stringify([{
				date:new Date(Date.now()-60_000).toISOString(),open:5990,high:6001,low:5989,close:6000,volume:1000,
			}]),{status:200}))
			.mockResolvedValueOnce(new Response(JSON.stringify([{
				symbol:'AAPL',name:'Apple Inc.',currency:'USD',exchangeShortName:'NASDAQ',type:'stock',
			}]),{status:200}));
		const provider=new FinancialModelingPrepMarketProvider({apiKey:'fmp-test-secret',fetcher});

		await expect(provider.getHistory(asset,'2026-11-01','2026-11-05','1d')).resolves.toMatchObject([
			{open:5990,high:6001,low:5989,close:6000},
		]);
		await expect(provider.search('Apple',5)).resolves.toEqual([{
			symbol:'AAPL',name:'Apple Inc.',exchange:'NASDAQ',type:'stock',currency:'USD',
		}]);
		expect(String(fetcher.mock.calls[0][0])).toContain('/stable/historical-price-eod/full?symbol=AAPL');
		expect(String(fetcher.mock.calls[1][0])).toContain('/stable/search-symbol?query=Apple&limit=5');
		expect(String(fetcher.mock.calls[1][0])).toContain('apikey=fmp-test-secret');
	});

	it('parses Alpha Vantage daily stock history',async()=>{
		const fetcher=vi.fn().mockResolvedValue(new Response(JSON.stringify({
			'Meta Data':{'2. Symbol':'AAPL'},
			'Time Series (Daily)':{
				'2026-11-04':{'1. open':'190','2. high':'193','3. low':'189','4. close':'192.5','5. volume':'1000'},
			},
		}),{status:200}));
		const provider=new AlphaVantageMarketProvider({apiKey:'alpha-test-secret',fetcher});

		await expect(provider.getHistory(asset,'2026-11-01','2026-11-05','1d')).resolves.toMatchObject([
			{open:190,high:193,low:189,close:192.5,volume:1000},
		]);
		expect(String(fetcher.mock.calls[0][0])).toContain('function=TIME_SERIES_DAILY');
		expect(String(fetcher.mock.calls[0][0])).toContain('apikey=alpha-test-secret');
	});

	it('requests normalized Massive stock history with UTC bounds and server-side authentication',async()=>{
		const key='massive-history-test-key';
		const timestamp=Date.now()-120_000;
		const fetcher=vi.fn().mockResolvedValue(new Response(JSON.stringify({
			results:[{t:timestamp,o:190,h:193,l:189,c:192.5,v:1000}],
		}),{status:200}));
		const provider=new MassiveMarketProvider({apiKey:key,fetcher});

		await expect(provider.getHistory(asset,new Date(timestamp-60_000).toISOString(),
			new Date(timestamp+60_000).toISOString(),'1m')).resolves.toEqual([
			{time:Math.floor(timestamp/1000),open:190,high:193,low:189,close:192.5,volume:1000},
		]);
		const [url,options]=fetcher.mock.calls[0];
		expect(String(url)).toContain('/v2/aggs/ticker/AAPL/range/1/minute/');
		expect(String(url)).toContain('adjusted=true');
		expect(String(url)).toContain('sort=asc');
		expect(String(url)).not.toContain(key);
		expect(options?.headers).toMatchObject({Authorization:`Bearer ${key}`});
	});

	it('keeps supported Massive history symbols explicit and rejects unsupported intervals before requesting',async()=>{
		const forex={id:'EURUSD',ticker:'EURUSD=X',name:'Euro / US Dollar',type:'FOREX' as const,currency:'USD'};
		const unsupported={id:'XYZ',ticker:'XYZ-USD',name:'Unsupported asset',type:'CRYPTO' as const,currency:'USD'};
		const fetcher=vi.fn();
		const provider=new MassiveMarketProvider({apiKey:'massive-unsupported-test-key',fetcher});

		expect(supportsMassiveHistoryAsset(asset)).toBe(true);
		expect(supportsMassiveHistoryAsset(forex)).toBe(true);
		expect(supportsMassiveHistoryAsset(unsupported)).toBe(false);
		await expect(provider.getHistory(asset,'2026-11-01','2026-11-02','2m')).rejects.toThrow('does not support');
		expect(fetcher).not.toHaveBeenCalled();
	});

	it('reports Massive historical entitlement failures without leaking credentials or retrying',async()=>{
		const key='massive-history-private-key';
		const fetcher=vi.fn().mockResolvedValue(new Response('forbidden',{status:403}));
		const provider=new MassiveMarketProvider({apiKey:key,fetcher});

		const error=await provider.getHistory(asset,'2026-11-01','2026-11-02','1m').catch(value=>value);
		expect(error).toMatchObject({code:'SUBSCRIPTION_RESTRICTED',status:403});
		expect(error.message).not.toContain(key);
		expect(fetcher).toHaveBeenCalledOnce();
	});

});
