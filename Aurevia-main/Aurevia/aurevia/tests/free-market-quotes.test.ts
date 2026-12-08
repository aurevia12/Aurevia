import {afterEach,describe,expect,it,vi} from 'vitest';
import {
	getFreeMarketCryptoHistory,
	getFreeMarketQuote,
	getFreeMarketTopOfBook,
	probeFreeMarketProviders,
	resetFreeProviderCooldownsForTests,
} from '@/lib/free-market-quotes';

afterEach(()=>{
	resetFreeProviderCooldownsForTests();
	vi.useRealTimers();
	vi.unstubAllEnvs();
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

function jsonResponse(data:unknown){
	return new Response(JSON.stringify(data),{status:200,headers:{'content-type':'application/json'}});
}

function coinGeckoSearch(id='bitcoin',symbol='btc'){
	return jsonResponse({coins:[{id,symbol,name:id,market_cap_rank:1}]});
}

describe('free crypto market history',()=>{
	it('resolves CoinGecko IDs through search and authenticates OHLC requests with the Demo key',async()=>{
		const timestamp=Date.UTC(2026,0,1);
		const fetcher=vi.fn().mockImplementation((input:URL|string)=>{
			const url=new URL(String(input));
			if(url.pathname.endsWith('/search'))return coinGeckoSearch('bitcoin','btc');
			return new Response(JSON.stringify([
				[timestamp+60_000,100,110,95,105],
				[timestamp,90,102,88,100],
			]),{status:200,headers:{'content-type':'application/json'}});
		});
		vi.stubGlobal('fetch',fetcher);

		await expect(getFreeMarketCryptoHistory('BTC','5d',{coingeckoApiKey:'coingecko-test-key'})).resolves.toEqual([
			{time:timestamp/1000,open:90,high:102,low:88,close:100,volume:null},
			{time:(timestamp+60_000)/1000,open:100,high:110,low:95,close:105,volume:null},
		]);
		expect(String(fetcher.mock.calls[0][0])).toBe('https://api.coingecko.com/api/v3/search?query=BTC');
		expect(String(fetcher.mock.calls[1][0])).toBe('https://api.coingecko.com/api/v3/coins/bitcoin/ohlc?vs_currency=usd&days=7');
		expect(fetcher.mock.calls.every(([,options])=>options.headers['x-cg-demo-api-key']==='coingecko-test-key')).toBe(true);
	});

	it('does not request history for an unsupported asset or timeframe',async()=>{
		const fetcher=vi.fn();
		vi.stubGlobal('fetch',fetcher);

		await expect(getFreeMarketCryptoHistory('DOGE','1d')).resolves.toEqual([]);
		expect(fetcher).not.toHaveBeenCalled();
	});

	it('does not guess a CoinGecko ID when search has no exact symbol match',async()=>{
		const fetcher=vi.fn().mockResolvedValue(jsonResponse({coins:[{id:'some-other-token',symbol:'OTH'}]}));
		vi.stubGlobal('fetch',fetcher);

		await expect(getFreeMarketCryptoHistory('AUREVIA_TEST','5d')).resolves.toEqual([]);
		expect(fetcher).toHaveBeenCalledOnce();
		expect(String(fetcher.mock.calls[0][0])).toContain('/search?query=AUREVIA_TEST');
	});

	it('rejects ambiguous CoinGecko symbol matches without a known canonical ID',async()=>{
		const fetcher=vi.fn().mockResolvedValue(jsonResponse({coins:[
			{id:'first-ambiguous-coin',symbol:'AUREVIA_DUP'},
			{id:'second-ambiguous-coin',symbol:'AUREVIA_DUP'},
		]}));
		vi.stubGlobal('fetch',fetcher);

		await expect(getFreeMarketCryptoHistory('AUREVIA_DUP','5d')).resolves.toEqual([]);
		expect(fetcher).toHaveBeenCalledOnce();
	});
});

describe('free market quote freshness',()=>{
	it('coalesces and caches identical stock quotes without creating duplicate Yahoo requests',async()=>{
		const now=Date.now();
		const fetcher=vi.fn().mockResolvedValue(jsonResponse({chart:{result:[{meta:{
			regularMarketPrice:200,regularMarketTime:Math.floor(now/1_000),chartPreviousClose:198,
		}}]}}));
		vi.stubGlobal('fetch',fetcher);

		const [first,second]=await Promise.all([
			getFreeMarketQuote('AAPL'),
			getFreeMarketQuote('AAPL'),
		]);
		expect(first).toMatchObject({source:'Yahoo Finance',price:200,dataStatus:'LIVE'});
		expect(second).toMatchObject({source:'Yahoo Finance',price:200,dataStatus:'LIVE'});
		await expect(getFreeMarketQuote('AAPL')).resolves.toMatchObject({
			source:'Yahoo Finance',price:200,dataStatus:'CACHED',
		});
		expect(fetcher).toHaveBeenCalledOnce();
	});

	it('keeps provider-delayed quotes labeled delayed after cache hits',async()=>{
		const now=Date.now();
		const fetcher=vi.fn().mockResolvedValue(jsonResponse({chart:{result:[{meta:{
			regularMarketPrice:200,regularMarketTime:Math.floor((now-90_000)/1_000),chartPreviousClose:198,
		}}]}}));
		vi.stubGlobal('fetch',fetcher);

		await expect(getFreeMarketQuote('AAPL')).resolves.toMatchObject({
			source:'Yahoo Finance',isStale:false,dataStatus:'DELAYED',
		});
		await expect(getFreeMarketQuote('AAPL')).resolves.toMatchObject({
			source:'Yahoo Finance',isStale:false,dataStatus:'DELAYED',
		});
		expect(fetcher).toHaveBeenCalledOnce();
	});

	it('keeps stale cached stock values marked stale and avoids retrying them on every request',async()=>{
		const now=new Date('2026-12-01T12:00:00.000Z');
		vi.useFakeTimers();
		vi.setSystemTime(now);
		const fetcher=vi.fn().mockResolvedValue(jsonResponse({chart:{result:[{meta:{
			regularMarketPrice:200,regularMarketTime:Math.floor((now.getTime()-6*60_000)/1_000),chartPreviousClose:198,
		}}]}}));
		vi.stubGlobal('fetch',fetcher);

		const first=await getFreeMarketQuote('AAPL');
		expect(first).toMatchObject({
			source:'Yahoo Finance',isStale:true,dataStatus:'STALE',
		});
		const requestsBeforeCacheHit=fetcher.mock.calls.length;
		await expect(getFreeMarketQuote('AAPL')).resolves.toMatchObject({
			source:'Yahoo Finance',isStale:true,dataStatus:'STALE',
		});
		expect(fetcher).toHaveBeenCalledTimes(requestsBeforeCacheHit);

		vi.setSystemTime(new Date(now.getTime()+6*60_000));
		fetcher.mockResolvedValue(new Response('provider unavailable',{status:503}));
		await expect(getFreeMarketQuote('AAPL')).resolves.toMatchObject({
			source:'Yahoo Finance',isStale:true,dataStatus:'STALE',
			staleReason:'Provider refresh failed; showing the last cached quote.',
		});
		expect(fetcher.mock.calls.length).toBeGreaterThan(requestsBeforeCacheHit);
	});

	it('normalizes supported USD crypto symbols before caching to share one quote',async()=>{
		const now=Date.now();
		const fetcher=vi.fn().mockImplementation((input:URL|string)=>{
			if(String(input).includes('/search?'))return coinGeckoSearch();
			return jsonResponse({bitcoin:{
				usd:70_000,usd_24h_change:1,last_updated_at:Math.floor(now/1_000),
			}});
		});
		vi.stubGlobal('fetch',fetcher);

		const [base,pair]=await Promise.all([
			getFreeMarketQuote('BTC'),
			getFreeMarketQuote('BTC-USD'),
		]);
		expect(base).toMatchObject({symbol:'BTC',source:'CoinGecko',price:70_000});
		expect(pair).toMatchObject({symbol:'BTC-USD',source:'CoinGecko',price:70_000});
		expect(fetcher).toHaveBeenCalledTimes(2);
	});

	it.each(['AAPL','MSFT','NVDA','AMZN','GOOGL','TSLA'])('maps supported stock %s to the Yahoo Finance quote symbol',async symbol=>{
		const now=Date.now();
		const fetcher=vi.fn().mockResolvedValue(jsonResponse({chart:{result:[{meta:{
			regularMarketPrice:200,regularMarketTime:Math.floor(now/1_000),chartPreviousClose:198,
		}}]}}));
		vi.stubGlobal('fetch',fetcher);

		await expect(getFreeMarketQuote(symbol)).resolves.toMatchObject({
			symbol,source:'Yahoo Finance',price:200,isStale:false,
		});
		expect(String(fetcher.mock.calls[0][0])).toContain(`/chart/${symbol}?`);
		expect(fetcher).toHaveBeenCalledOnce();
	});

	it('maps major FX pairs to Yahoo Finance provider symbols',async()=>{
		const now=Date.now();
		const fetcher=vi.fn().mockResolvedValue(jsonResponse({chart:{result:[{meta:{
			regularMarketPrice:1.2,regularMarketTime:Math.floor(now/1_000),chartPreviousClose:1.19,
		}}]}}));
		vi.stubGlobal('fetch',fetcher);

		await expect(getFreeMarketQuote('USDCHF')).resolves.toMatchObject({
			source:'Yahoo Finance',price:1.2,isStale:false,
		});
		expect(String(fetcher.mock.calls[0][0])).toContain('/chart/USDCHF%3DX?');
		expect(fetcher).toHaveBeenCalledOnce();
	});

	it('coalesces concurrent Massive order-book requests for the same provider and symbol',async()=>{
		let resolveResponse!:(response:Response)=>void;
		const fetcher=vi.fn(()=>new Promise<Response>(resolve=>{resolveResponse=resolve}));
		vi.stubGlobal('fetch',fetcher);
		const asset={id:'AAPL',ticker:'AAPL',type:'STOCK'};
		const providers={massiveApiKey:'massive-coalesced-key'};
		const first=getFreeMarketTopOfBook(asset,providers);
		const second=getFreeMarketTopOfBook(asset,providers);
		expect(fetcher).toHaveBeenCalledOnce();
		resolveResponse(jsonResponse({status:'OK',results:{p:99,P:101,t:Date.now()*1e6}}));

		await expect(Promise.all([first,second])).resolves.toMatchObject([
			{bid:99,ask:101,source:'Massive',isStale:false},
			{bid:99,ask:101,source:'Massive',isStale:false},
		]);
	});

	it('probes configured providers with their configured endpoints and reports delayed feeds honestly',async()=>{
		const now=Date.now();
		const date=new Date(now).toISOString().slice(0,10);
		const fetcher=vi.fn(async(input:URL|string)=>{
			const url=new URL(String(input));
			if(url.hostname==='api.coingecko.com'&&url.pathname.endsWith('/search')){
				return jsonResponse({coins:[{id:'ethereum',symbol:'eth'}]});
			}
			if(url.hostname==='data-api.binance.vision'){
				return jsonResponse({lastPrice:'101',prevClosePrice:'100',priceChange:'1',priceChangePercent:'1',closeTime:now});
			}
			if(url.hostname==='api.coingecko.com'){
				return jsonResponse({ethereum:{usd:3_000,usd_24h_change:1,last_updated_at:Math.floor(now/1000)}});
			}
			if(url.hostname==='pro-api.coinmarketcap.com'){
				return jsonResponse({data:{ETH:{quote:{USD:{price:3_001,percent_change_24h:1,last_updated:new Date(now).toISOString()}}}}});
			}
			if(url.hostname==='marketdata.example'){
				return jsonResponse({status:'OK',results:{p:99,P:101,t:now*1e6}});
			}
			if(url.hostname==='fx.example'){
				return jsonResponse([{base:'EUR',quote:'USD',rate:1.1,date}]);
			}
			return new Response('unavailable',{status:503});
		});
		vi.stubGlobal('fetch',fetcher);

		const providers=await probeFreeMarketProviders({
			binanceApiKey:'binance-probe-key',coingeckoApiKey:'coingecko-probe-key',
			coinMarketCapApiKey:'cmc-probe-key',massiveApiKey:'massive-probe-key',
			massiveApiBaseUrl:'https://marketdata.example',frankfurterApiUrl:'https://fx.example/v2',
		});
		expect(providers.find(provider=>provider.source==='Binance')).toMatchObject({status:'HEALTHY',feedType:'LIVE',configured:true});
		expect(providers.find(provider=>provider.source==='CoinGecko')).toMatchObject({status:'HEALTHY',feedType:'LIVE'});
		expect(providers.find(provider=>provider.source==='CoinMarketCap')).toMatchObject({status:'HEALTHY',feedType:'LIVE'});
		expect(providers.find(provider=>provider.source==='Massive')).toMatchObject({status:'HEALTHY',feedType:'LIVE'});
		expect(providers.find(provider=>provider.source==='Frankfurter')).toMatchObject({status:'STALE',feedType:'DELAYED'});
		expect(fetcher.mock.calls.some(([input])=>String(input).startsWith('https://fx.example/v2/'))).toBe(true);
		expect(JSON.stringify(providers)).not.toMatch(/probe-key|secret/i);
	});

	it('separates Massive entitlement failures from API rate limits in provider health',async()=>{
		vi.spyOn(console,'warn').mockImplementation(()=>{});
		const fetcher=vi.fn(async(input:URL|string)=>{
			if(String(input).includes('marketdata.example')){
				return new Response('plan entitlement required',{status:403});
			}
			return new Response('unavailable',{status:503});
		});
		vi.stubGlobal('fetch',fetcher);

		const providers=await probeFreeMarketProviders({
			massiveApiKey:'massive-entitlement-test-key',massiveApiBaseUrl:'https://marketdata.example',
		});
		expect(providers.find(provider=>provider.source==='Massive')).toMatchObject({
			status:'FAILING',errorCode:'PLAN_OR_PRODUCT_ENTITLEMENT_REQUIRED',httpStatus:403,rateLimitStatus:'CLEAR',
		});
	});

	it('sends the optional API key only to Binance',async()=>{
		const now=new Date('2026-12-01T12:00:00.000Z');
		vi.useFakeTimers();
		vi.setSystemTime(now);
		const fetcher=vi.fn().mockImplementation(()=>jsonResponse({
			lastPrice:'100',
			closeTime:now.getTime()-60_000,
		}));
		vi.stubGlobal('fetch',fetcher);

		await expect(getFreeMarketQuote('BTCUSDT',{binanceApiKey:'binance-test-key'})).resolves.toMatchObject({source:'Binance'});

		expect(fetcher).toHaveBeenCalledOnce();
		expect(fetcher.mock.calls[0][1]).toMatchObject({headers:expect.objectContaining({'X-MBX-APIKEY':'binance-test-key'})});
	});

	it('does not present a Binance USDT quote as a USD quote',async()=>{
		const fetcher=vi.fn().mockResolvedValue(jsonResponse({}));
		vi.stubGlobal('fetch',fetcher);

		await getFreeMarketQuote('BTC');

		expect(fetcher.mock.calls.some(([input])=>String(input).includes('data-api.binance.vision'))).toBe(false);
	});

	describe('free market top of book',()=>{
		it('uses the first actual Binance bid and ask levels and records observation time',async()=>{
			const now=new Date('2026-12-01T12:00:00.000Z');
			vi.useFakeTimers();
			vi.setSystemTime(now);
			const fetcher=vi.fn().mockResolvedValue(jsonResponse({
				bids:[['99.5','2.1'],['99.4','4.2']],
				asks:[['100.5','1.3'],['100.6','3.7']],
			}));
			vi.stubGlobal('fetch',fetcher);

			await expect(getFreeMarketTopOfBook(
				{id:'BTC',ticker:'BTC-USDT',type:'CRYPTO'},
				{binanceApiKey:'binance-test-key'},
			)).resolves.toEqual({
				bid:99.5,ask:100.5,updatedAt:now.toISOString(),source:'Binance',
				timestampKind:'OBSERVED',isStale:false,
			});
			expect(String(fetcher.mock.calls[0][0])).toBe('https://data-api.binance.vision/api/v3/depth?symbol=BTCUSDT&limit=10');
			expect(fetcher.mock.calls[0][1]).toMatchObject({headers:expect.objectContaining({'X-MBX-APIKEY':'binance-test-key'})});
		});

		it('uses the public Binance book without requiring an API key',async()=>{
			const fetcher=vi.fn().mockResolvedValue(jsonResponse({
				bids:[['99.5','2.1']],asks:[['100.5','1.3']],
			}));
			vi.stubGlobal('fetch',fetcher);

			await expect(getFreeMarketTopOfBook({id:'BTC',ticker:'BTC-USDT',type:'CRYPTO'}))
				.resolves.toMatchObject({bid:99.5,ask:100.5,source:'Binance',isStale:false});

			expect(String(fetcher.mock.calls[0][0])).toBe('https://data-api.binance.vision/api/v3/depth?symbol=BTCUSDT&limit=10');
			expect(fetcher.mock.calls[0][1].headers).not.toHaveProperty('X-MBX-APIKEY');
		});

		it('rejects crossed or malformed Binance snapshots',async()=>{
			const fetcher=vi.fn().mockResolvedValue(jsonResponse({
				bids:[['101','1']],asks:[['100','1']],
			}));
			vi.stubGlobal('fetch',fetcher);

			await expect(getFreeMarketTopOfBook({id:'BTC',ticker:'BTC-USDT',type:'CRYPTO'})).resolves.toBeNull();
		});

		it('rejects empty books and Binance provider errors',async()=>{
			const fetcher=vi.fn()
				.mockResolvedValueOnce(jsonResponse({bids:[],asks:[]}))
				.mockResolvedValueOnce(new Response('',{status:503}));
			vi.stubGlobal('fetch',fetcher);

			await expect(getFreeMarketTopOfBook({id:'BTC',ticker:'BTC-USDT',type:'CRYPTO'})).resolves.toBeNull();
			await expect(getFreeMarketTopOfBook({id:'BTC',ticker:'BTC-USDT',type:'CRYPTO'})).resolves.toBeNull();
			expect(fetcher).toHaveBeenCalledTimes(2);
		});

		it('backs off after Binance rate limits for the same credential',async()=>{
			const fetcher=vi.fn().mockResolvedValue(
				new Response('',{status:429,headers:{'retry-after':'120'}}),
			);
			vi.stubGlobal('fetch',fetcher);
			const asset={id:'BTC',ticker:'BTC-USDT',type:'CRYPTO'};
			const providers={binanceApiKey:'binance-rate-limit-test-key'};

			await expect(getFreeMarketTopOfBook(asset,providers)).resolves.toBeNull();
			await expect(getFreeMarketTopOfBook(asset,providers)).resolves.toBeNull();

			expect(fetcher).toHaveBeenCalledOnce();
		});

		it('does not label the Binance USDT order book as a USD order book',async()=>{
			const fetcher=vi.fn();
			vi.stubGlobal('fetch',fetcher);

			await expect(getFreeMarketTopOfBook({id:'BTC',ticker:'BTC-USD',type:'CRYPTO'})).resolves.toBeNull();
			expect(fetcher).not.toHaveBeenCalled();
		});

		it.each(['AAPL','MSFT','NVDA'])('uses a fresh Massive NBBO response for %s with Bearer authentication',async ticker=>{
			const now=new Date('2026-12-01T12:00:00.000Z');
			vi.useFakeTimers();
			vi.setSystemTime(now);
			const timestamp=Math.floor((now.getTime()-10_000)*1e6);
			const fetcher=vi.fn().mockResolvedValue(jsonResponse({
				status:'OK',
				results:{p:99.75,P:100.25,t:timestamp},
			}));
			vi.stubGlobal('fetch',fetcher);

			await expect(getFreeMarketTopOfBook(
				{id:ticker,ticker,type:'STOCK'},
				{massiveApiKey:'massive-test-key',massiveApiBaseUrl:'https://api.massive.com'},
			)).resolves.toMatchObject({
				bid:99.75,ask:100.25,source:'Massive',timestampKind:'PROVIDER',isStale:false,
				updatedAt:'2026-12-01T11:59:50.000Z',
			});
			expect(String(fetcher.mock.calls[0][0])).toBe(`https://api.massive.com/v2/last/nbbo/${ticker}`);
			expect(fetcher.mock.calls[0][1].headers).toMatchObject({Authorization:'Bearer massive-test-key'});
			expect(String(fetcher.mock.calls[0][0])).not.toContain('massive-test-key');
		});

		it.each([
			{status:401,body:'invalid API key',errorCode:'CREDENTIAL_REJECTED'},
			{status:403,body:'Invalid API key',errorCode:'CREDENTIAL_REJECTED'},
			{status:403,body:'Stocks data requires a higher subscription plan',errorCode:'PLAN_OR_PRODUCT_ENTITLEMENT_REQUIRED'},
			{status:403,body:'Real-time data access is not included',errorCode:'DATA_ENTITLEMENT_RESTRICTED'},
			{status:403,body:'Exchange agreement required',errorCode:'EXCHANGE_AGREEMENT_REQUIRED'},
			{status:429,body:'',errorCode:'RATE_LIMITED'},
		])('fails closed without retrying Massive HTTP $status responses',async({status,body,errorCode})=>{
			const fetcher=vi.fn().mockResolvedValue(new Response(body,{status}));
			const warning=vi.spyOn(console,'warn').mockImplementation(()=>undefined);
			vi.stubGlobal('fetch',fetcher);

			await expect(getFreeMarketTopOfBook(
				{id:'AAPL',ticker:'AAPL',type:'STOCK'},
				{massiveApiKey:'massive-test-key'},
			)).resolves.toBeNull();
			expect(fetcher).toHaveBeenCalledOnce();
			expect(warning).toHaveBeenCalledWith('[market-data] Massive provider request failed.',expect.objectContaining({
				httpStatus:status,errorCode,
			}));
			expect(JSON.stringify(warning.mock.calls)).not.toContain('massive-test-key');
		});

		it.each([
			{label:'missing bid',bid:undefined,ask:100.25},
			{label:'missing ask',bid:99.75,ask:undefined},
			{label:'invalid timestamp',bid:99.75,ask:100.25,timestamp:0},
			{label:'crossed book',bid:101,ask:100.25},
		])('rejects Massive NBBO with $label',async({bid,ask,timestamp})=>{
			const freshTimestamp=Math.floor(Date.now()*1e6)-1_000_000_000;
			const fetcher=vi.fn().mockResolvedValue(jsonResponse({
				status:'OK',
				results:{p:bid,P:ask,t:timestamp??freshTimestamp},
			}));
			vi.stubGlobal('fetch',fetcher);

			await expect(getFreeMarketTopOfBook(
				{id:'AAPL',ticker:'AAPL',type:'STOCK'},
				{massiveApiKey:'massive-test-key'},
			)).resolves.toBeNull();
		});

		it('rejects delayed Massive responses even when the quote shape is otherwise valid',async()=>{
			const now=Date.now();
			const fetcher=vi.fn().mockResolvedValue(jsonResponse({
				status:'DELAYED',
				results:{p:99.75,P:100.25,t:Math.floor(now*1e6)},
			}));
			vi.stubGlobal('fetch',fetcher);

			await expect(getFreeMarketTopOfBook(
				{id:'AAPL',ticker:'AAPL',type:'STOCK'},
				{massiveApiKey:'massive-test-key'},
			)).resolves.toBeNull();
		});

		it('marks stale Massive NBBO data as stale instead of replacing its timestamp',async()=>{
			const now=new Date('2026-12-01T12:00:00.000Z');
			vi.useFakeTimers();
			vi.setSystemTime(now);
			const timestamp=Math.floor((now.getTime()-6*60_000)*1e6);
			const fetcher=vi.fn().mockResolvedValue(jsonResponse({
				status:'OK',results:{p:99.75,P:100.25,t:timestamp},
			}));
			vi.stubGlobal('fetch',fetcher);

			await expect(getFreeMarketTopOfBook(
				{id:'AAPL',ticker:'AAPL',type:'STOCK'},
				{massiveApiKey:'massive-test-key'},
			)).resolves.toMatchObject({bid:99.75,ask:100.25,isStale:true});
		});
	});

	it('uses the Binance close timestamp for quote freshness',async()=>{
		const now=new Date('2026-12-01T12:00:00.000Z');
		vi.useFakeTimers();
		vi.setSystemTime(now);
		const fetcher=vi.fn().mockImplementation(()=>jsonResponse({
			lastPrice:'100',
			prevClosePrice:'98',
			priceChange:'2',
			priceChangePercent:'2.04',
			closeTime:now.getTime()-60_000,
		}));
		vi.stubGlobal('fetch',fetcher);

		const quote=await getFreeMarketQuote('BTCUSDT');

		expect(quote).toMatchObject({
			source:'Binance',
			updatedAt:'2026-12-01T11:59:00.000Z',
			isStale:false,
		});
	});

	it('marks Binance quotes older than five minutes stale',async()=>{
		const now=new Date('2026-12-01T12:00:00.000Z');
		vi.useFakeTimers();
		vi.setSystemTime(now);
		const fetcher=vi.fn().mockImplementation(()=>jsonResponse({
			lastPrice:'100',
			closeTime:now.getTime()-6*60_000,
		}));
		vi.stubGlobal('fetch',fetcher);

		await expect(getFreeMarketQuote('BTCUSDT')).resolves.toMatchObject({
			source:'Binance',
			updatedAt:'2026-12-01T11:54:00.000Z',
			isStale:true,
		});
	});

	it('rejects missing provider timestamps instead of substituting the server clock',async()=>{
		const now=new Date('2026-12-01T12:00:00.000Z');
		vi.useFakeTimers();
		vi.setSystemTime(now);
		const fetcher=vi.fn().mockImplementation((input:URL|string)=>{
			const url=String(input);
			if(url.includes('data-api.binance.vision'))return jsonResponse({lastPrice:'100'});
			if(url.includes('/search?'))return coinGeckoSearch();
			if(url.includes('coingecko.com'))return jsonResponse({bitcoin:{usd:100,usd_24h_change:1}});
			if(url.includes('yahoo.com'))return jsonResponse({chart:{result:[{meta:{regularMarketPrice:100}}]}});
			return jsonResponse({});
		});
		vi.stubGlobal('fetch',fetcher);

		await expect(getFreeMarketQuote('BTCUSDT')).resolves.toBeNull();
	});

	it('rejects provider timestamps in the future',async()=>{
		const now=new Date('2026-12-01T12:00:00.000Z');
		vi.useFakeTimers();
		vi.setSystemTime(now);
		const future=Math.floor((now.getTime()+60_000)/1_000);
		const fetcher=vi.fn().mockImplementation((input:URL|string)=>{
			const url=String(input);
			if(url.includes('data-api.binance.vision'))return jsonResponse({lastPrice:'100',closeTime:now.getTime()+60_000});
			if(url.includes('/search?'))return coinGeckoSearch();
			if(url.includes('coingecko.com'))return jsonResponse({bitcoin:{usd:100,last_updated_at:future}});
			if(url.includes('yahoo.com'))return jsonResponse({chart:{result:[{meta:{regularMarketPrice:100,regularMarketTime:future}}]}});
			return jsonResponse({});
		});
		vi.stubGlobal('fetch',fetcher);

		await expect(getFreeMarketQuote('BTCUSDT')).resolves.toBeNull();
	});

	it('requests and respects CoinGecko last-updated timestamps',async()=>{
		const now=new Date('2026-12-01T12:00:00.000Z');
		vi.useFakeTimers();
		vi.setSystemTime(now);
		const fetcher=vi.fn().mockImplementation((input:URL|string)=>{
			const url=String(input);
			if(url.includes('data-api.binance.vision'))return jsonResponse({});
			if(url.includes('/search?'))return coinGeckoSearch();
			return jsonResponse({bitcoin:{
				usd:100,
				usd_24h_change:1,
				last_updated_at:Math.floor((now.getTime()-10*60_000)/1_000),
			}});
		});
		vi.stubGlobal('fetch',fetcher);

		const quote=await getFreeMarketQuote('BTC');

		const priceCall=fetcher.mock.calls.find(([input])=>String(input).includes('/simple/price'));
		expect(String(priceCall?.[0])).toContain('include_last_updated_at=true');
		expect(quote).toMatchObject({
			source:'CoinGecko',
			updatedAt:'2026-12-01T11:50:00.000Z',
			isStale:true,
		});
	});

	it('sends the configured CoinGecko key only to the CoinGecko endpoint',async()=>{
		const now=new Date('2026-12-01T12:00:00.000Z');
		vi.useFakeTimers();
		vi.setSystemTime(now);
		const fetcher=vi.fn().mockImplementation((input:URL|string)=>{
			if(String(input).includes('data-api.binance.vision'))return jsonResponse({});
			if(String(input).includes('/search?'))return coinGeckoSearch();
			return jsonResponse({bitcoin:{
				usd:100,usd_24h_change:1,last_updated_at:Math.floor((now.getTime()-60_000)/1_000),
			}});
		});
		vi.stubGlobal('fetch',fetcher);

		await expect(getFreeMarketQuote('BTC',{coingeckoApiKey:'coingecko-test-key'}))
			.resolves.toMatchObject({source:'CoinGecko',isStale:false});

		const binanceCall=fetcher.mock.calls.find(([input])=>String(input).includes('data-api.binance.vision'));
		const coinGeckoCalls=fetcher.mock.calls.filter(([input])=>String(input).includes('coingecko.com'));
		expect(binanceCall).toBeUndefined();
		expect(coinGeckoCalls.length).toBeGreaterThan(0);
		expect(coinGeckoCalls.every(([,options])=>options.headers['x-cg-demo-api-key']==='coingecko-test-key')).toBe(true);
	});

	it('caches successful CoinGecko requests by credential scope and endpoint',async()=>{
		const now=new Date('2026-12-01T12:00:00.000Z');
		vi.useFakeTimers();
		vi.setSystemTime(now);
		vi.stubEnv('NODE_ENV','production');
		const fetcher=vi.fn().mockImplementation((input:URL|string)=>{
			const url=String(input);
			if(url.includes('data-api.binance.vision'))return jsonResponse({});
			if(url.includes('/search?'))return coinGeckoSearch();
			if(url.includes('/simple/price'))return jsonResponse({bitcoin:{
				usd:100,last_updated_at:Math.floor((now.getTime()-60_000)/1_000),
			}});
			return jsonResponse({});
		});
		vi.stubGlobal('fetch',fetcher);

		const firstQuote=getFreeMarketQuote('BTC',{coingeckoApiKey:'cache-scope-test-key'});
		await vi.advanceTimersByTimeAsync(2_500);
		await expect(firstQuote).resolves.toMatchObject({source:'CoinGecko',price:100});
		const coinGeckoRequestCount=fetcher.mock.calls.filter(([input])=>String(input).includes('coingecko.com')).length;

		await expect(getFreeMarketQuote('BTC',{coingeckoApiKey:'cache-scope-test-key'}))
			.resolves.toMatchObject({source:'CoinGecko',price:100});
		expect(fetcher.mock.calls.filter(([input])=>String(input).includes('coingecko.com'))).toHaveLength(coinGeckoRequestCount);
	});

	it('backs off after CoinGecko rate limits and resumes after Retry-After',async()=>{
		vi.stubEnv('NODE_ENV','production');
		let rateLimited=true;
		const fetcher=vi.fn().mockImplementation((input:URL|string)=>{
			const url=String(input);
			if(url.includes('data-api.binance.vision'))return jsonResponse({});
			if(url.includes('/search?')){
				if(rateLimited){
					rateLimited=false;
					return new Response('',{status:429,headers:{'retry-after':'1'}});
				}
				return coinGeckoSearch();
			}
			if(url.includes('/simple/price'))return jsonResponse({bitcoin:{
				usd:100,last_updated_at:Math.floor((Date.now()-60_000)/1_000),
			}});
			return jsonResponse({});
		});
		vi.stubGlobal('fetch',fetcher);

		await expect(getFreeMarketQuote('BTC',{coingeckoApiKey:'coingecko-429-retry-key'})).resolves.toBeNull();
		const coingeckoRequestCount=fetcher.mock.calls.filter(([input])=>String(input).includes('coingecko.com')).length;
		await expect(getFreeMarketQuote('BTC',{coingeckoApiKey:'coingecko-429-retry-key'})).resolves.toBeNull();
		expect(fetcher.mock.calls.filter(([input])=>String(input).includes('coingecko.com'))).toHaveLength(coingeckoRequestCount);

		await new Promise(resolve=>setTimeout(resolve,2_600));
		await expect(getFreeMarketQuote('BTC',{coingeckoApiKey:'coingecko-429-retry-key'}))
			.resolves.toMatchObject({source:'CoinGecko',price:100});
	},10_000);

	it('uses CoinMarketCap when earlier crypto providers are unavailable',async()=>{
		const now=new Date('2026-12-01T12:00:00.000Z');
		vi.useFakeTimers();
		vi.setSystemTime(now);
		const fetcher=vi.fn().mockImplementation((input:URL|string)=>{
			const url=String(input);
			if(url.includes('coinmarketcap.com'))return jsonResponse({data:{BTC:{quote:{USD:{
				price:100,percent_change_24h:2,last_updated:new Date(now.getTime()-60_000).toISOString(),
			}}}}});
			return jsonResponse({});
		});
		vi.stubGlobal('fetch',fetcher);

		await expect(getFreeMarketQuote('BTC',{coinMarketCapApiKey:'coinmarketcap-test-key'}))
			.resolves.toMatchObject({source:'CoinMarketCap',price:100,isStale:false});

		const cmcCall=fetcher.mock.calls.find(([input])=>String(input).includes('coinmarketcap.com'));
		expect(cmcCall?.[1].headers).toMatchObject({'X-CMC_PRO_API_KEY':'coinmarketcap-test-key'});
		expect(fetcher.mock.calls.filter(([input])=>!String(input).includes('coinmarketcap.com'))
			.every(([,options])=>!JSON.stringify(options.headers).includes('coinmarketcap-test-key'))).toBe(true);
	});

	it('uses the Massive last-trade endpoint with a server-side Bearer header',async()=>{
		const now=new Date('2026-12-01T12:00:00.000Z');
		vi.useFakeTimers();
		vi.setSystemTime(now);
		const fetcher=vi.fn().mockImplementation((input:URL|string)=>{
			if(String(input).includes('api.massive.com'))return jsonResponse({
				status:'OK',results:{p:100,t:(now.getTime()-1_000)*1_000_000},
			});
			return jsonResponse({});
		});
		vi.stubGlobal('fetch',fetcher);

		await expect(getFreeMarketQuote('BTC',{massiveApiKey:'massive-test-key'}))
			.resolves.toMatchObject({source:'Massive',price:100,isStale:false});

		const massiveCall=fetcher.mock.calls.find(([input])=>String(input).includes('api.massive.com'));
		expect(String(massiveCall?.[0])).not.toContain('apiKey=');
		expect(massiveCall?.[1].headers).toMatchObject({Authorization:'Bearer massive-test-key'});
		expect(fetcher.mock.calls.filter(([input])=>!String(input).includes('api.massive.com'))
			.every(([input])=>!String(input).includes('massive-test-key'))).toBe(true);
	});

	it('uses a configured Frankfurter v2 endpoint for date-stamped FX rates',async()=>{
		const now=new Date('2026-12-01T12:00:00.000Z');
		vi.useFakeTimers();
		vi.setSystemTime(now);
		const fetcher=vi.fn().mockImplementation(()=>jsonResponse([{date:'2026-12-01',base:'EUR',quote:'USD',rate:1.1}]));
		vi.stubGlobal('fetch',fetcher);

		const quote=await getFreeMarketQuote('EURUSD',{frankfurterApiUrl:'https://api.frankfurter.dev/v2'});
		await expect(Promise.resolve(quote))
			.resolves.toMatchObject({source:'Frankfurter',price:1.1,isStale:true});

		expect(fetcher.mock.calls.some(([input])=>
			String(input)==='https://api.frankfurter.dev/v2/rates?base=EUR&quotes=USD',
		)).toBe(true);
	});

	it('keeps date-only FX quotes explicitly stale',async()=>{
		const now=new Date('2026-12-01T12:00:00.000Z');
		vi.useFakeTimers();
		vi.setSystemTime(now);
		const fetcher=vi.fn().mockImplementation(()=>jsonResponse({date:'2026-12-01',rates:{USD:1.1}}));
		vi.stubGlobal('fetch',fetcher);

		await expect(getFreeMarketQuote('EURUSD')).resolves.toMatchObject({
			source:'Frankfurter',
			updatedAt:'2026-12-01T00:00:00.000Z',
			isStale:true,
		});
	});
});
