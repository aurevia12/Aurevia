import {beforeEach,describe,expect,it,vi} from 'vitest';
import {getMarketAsset} from '@/lib/live-market';

const scheduler=vi.hoisted(()=>({priorities:[] as number[],serial:false}));

vi.mock('bottleneck',()=>({
	default:class{
		static strategy={OVERFLOW:1};
		private queue:Promise<unknown>=Promise.resolve();
		constructor(){}
		schedule<T>(optionsOrOperation:{priority:number}|(()=>Promise<T>),operation?:()=>Promise<T>){
			if(typeof optionsOrOperation==='function')return optionsOrOperation();
			scheduler.priorities.push(optionsOrOperation.priority);
			if(!scheduler.serial)return operation!();
			const result=this.queue.then(operation!);
			this.queue=result.then(()=>undefined,()=>undefined);
			return result;
		}
	},
}));

import {getConfiguredMarketHistory,getConfiguredMarketQuote,getConfiguredMarketSearch,getMarketProviderReadiness} from '@/lib/market-data/provider-manager';

beforeEach(()=>{
	vi.unstubAllEnvs();
	scheduler.priorities.length=0;
	scheduler.serial=false;
});

describe('market-data provider selection and readiness',()=>{
	it('uses in-process fixtures only for the isolated Twelve Data E2E environment',async()=>{
		vi.stubEnv('AUREVIA_E2E_TWELVE_DATA_MOCK','1');
		vi.stubEnv('AUREVIA_E2E_DATABASE_URL','postgresql://localhost/aurevia_e2e');
		vi.stubEnv('TWELVE_DATA_API_KEY','aurevia-e2e-only-not-a-real-key');
		const fetcher=vi.fn();
		vi.stubGlobal('fetch',fetcher);
		vi.resetModules();
		const isolated=await import('@/lib/market-data/provider-manager');
		const quote=await isolated.getConfiguredMarketQuote(getMarketAsset('BTC')!,{
			twelveDataApiKey:'aurevia-e2e-only-not-a-real-key',
			twelveDataBaseUrl:'https://api.twelvedata.com',
			productionLicenseConfirmed:false,
		});
		expect(quote).toMatchObject({price:100,source:'Twelve Data',isStale:false});
		expect(fetcher).not.toHaveBeenCalled();
	});

	it('uses Alpaca before Twelve Data for US stock quotes',async()=>{
		const key='alpaca-primary-key';
		const fetcher=vi.fn().mockResolvedValue(new Response(JSON.stringify({symbol:'AAPL',quote:{
			S:'AAPL',bp:192.4,ap:192.6,t:new Date().toISOString(),
		}}),{status:200}));
		vi.stubGlobal('fetch',fetcher);
		const quote=await getConfiguredMarketQuote(getMarketAsset('AAPL')!,{
			twelveDataApiKey:'twelve-fallback-key',twelveDataBaseUrl:'https://api.twelvedata.com',
			alpacaApiKey:key,alpacaApiSecret:'alpaca-primary-secret',alpacaDataFeed:'iex',productionLicenseConfirmed:false,
		});

		expect(quote).toMatchObject({price:192.5,source:'Alpaca',providerFeed:'IEX'});
		expect(fetcher).toHaveBeenCalledOnce();
		expect(String(fetcher.mock.calls[0][0])).toContain('data.alpaca.markets');
		expect(JSON.stringify(quote)).not.toContain(key);
	});

	it('tries Finnhub before Tiingo after Alpaca and Twelve Data fail',async()=>{
		const fetcher=vi.fn(async(input:RequestInfo|URL)=>{
			const url=String(input);
			if(url.includes('data.alpaca.markets')||url.includes('api.twelvedata.com')){
				return new Response('provider unavailable',{status:401});
			}
			if(url.includes('finnhub.io')){
				return new Response(JSON.stringify({
					c:192.5,d:2.5,dp:1.3158,pc:190,o:191,h:193,l:190,t:Math.floor(Date.now()/1000),
				}),{status:200});
			}
			throw new Error('Tiingo should not be requested before Finnhub.');
		});
		vi.stubGlobal('fetch',fetcher);
		const quote=await getConfiguredMarketQuote(getMarketAsset('AAPL')!,{
			twelveDataApiKey:'twelve-secondary-key',twelveDataBaseUrl:'https://api.twelvedata.com',
			alpacaApiKey:'alpaca-unavailable-key',alpacaApiSecret:'alpaca-unavailable-secret',
			finnhubApiKey:'finnhub-fallback-key',tiingoApiKey:'tiingo-last-fallback-key',
			alpacaDataFeed:'iex',productionLicenseConfirmed:false,
		});

		expect(quote).toMatchObject({source:'Finnhub',price:192.5});
		expect(fetcher).toHaveBeenCalledTimes(3);
	});

	it('uses Alpaca when Twelve Data is absent and sends credentials only in authentication headers',async()=>{
		const key='alpaca-market-key';
		const secret='alpaca-market-secret';
		const fetcher=vi.fn().mockResolvedValue(new Response(JSON.stringify({symbol:'AAPL',quote:{
			S:'AAPL',bp:192.4,ap:192.6,t:new Date().toISOString(),
		}}),{status:200}));
		vi.stubGlobal('fetch',fetcher);

		const quote=await getConfiguredMarketQuote(getMarketAsset('AAPL')!,{
			twelveDataApiKey:'',twelveDataBaseUrl:'https://api.twelvedata.com',
			alpacaApiKey:key,alpacaApiSecret:secret,alpacaDataFeed:'sip',productionLicenseConfirmed:false,
		},{requireExecutable:true});

		expect(quote).toMatchObject({source:'Alpaca',price:192.5,bid:192.4,ask:192.6,providerFeed:'SIP'});
		expect(String(fetcher.mock.calls[0][0])).toContain('feed=sip');
		expect(String(fetcher.mock.calls[0][0])).not.toContain(key);
		expect(String(fetcher.mock.calls[0][0])).not.toContain(secret);
		expect(fetcher.mock.calls[0][1]?.headers).toMatchObject({
			'APCA-API-KEY-ID':key,'APCA-API-SECRET-KEY':secret,
		});
	});

	it('keeps IEX stock quotes display-only instead of treating them as consolidated execution data',async()=>{
		const fetcher=vi.fn().mockResolvedValue(new Response(JSON.stringify({symbol:'AAPL',quote:{
			S:'AAPL',bp:192.4,ap:192.6,t:new Date().toISOString(),
		}}),{status:200}));
		vi.stubGlobal('fetch',fetcher);
		const keys={
			twelveDataApiKey:'',twelveDataBaseUrl:'https://api.twelvedata.com',
			alpacaApiKey:'iex-alpaca-key',alpacaApiSecret:'iex-alpaca-secret',
			alpacaDataFeed:'iex' as const,productionLicenseConfirmed:false,
		};

		await expect(getConfiguredMarketQuote(getMarketAsset('AAPL')!,keys))
			.resolves.toMatchObject({source:'Alpaca',providerFeed:'IEX'});
		await expect(getConfiguredMarketQuote(getMarketAsset('AAPL')!,keys,{requireExecutable:true}))
			.resolves.toBeNull();
		expect(fetcher).toHaveBeenCalledOnce();
	});

	it('starts Twelve Data failover before waiting for a stalled Alpaca request',async()=>{
		let resolveAlpaca!:(response:Response)=>void;
		const fetcher=vi.fn((input:RequestInfo|URL)=>{
			if(String(input).includes('data.alpaca.markets')){
				return new Promise<Response>(resolve=>{resolveAlpaca=resolve});
			}
			return Promise.resolve(new Response(JSON.stringify({
				close:'192.5',previous_close:'190',change:'2.5',percent_change:'1.3158',
				timestamp:Math.floor(Date.now()/1000),bid:'192.4',ask:'192.6',
			}),{status:200}));
		});
		vi.stubGlobal('fetch',fetcher);
		vi.useFakeTimers();
		const result=getConfiguredMarketQuote(getMarketAsset('AAPL')!,{
			twelveDataApiKey:'available-twelve-key',twelveDataBaseUrl:'https://api.twelvedata.com',
			alpacaApiKey:'slow-alpaca-key',alpacaApiSecret:'slow-alpaca-secret',
			alpacaDataFeed:'iex',productionLicenseConfirmed:false,
		});

		expect(fetcher).toHaveBeenCalledOnce();
		await vi.advanceTimersByTimeAsync(250);
		await expect(result).resolves.toMatchObject({source:'Twelve Data',price:192.5});
		resolveAlpaca(new Response(JSON.stringify({symbol:'AAPL',quote:{
			S:'AAPL',bp:192.4,ap:192.6,t:new Date().toISOString(),
		}}),{status:200}));
		expect(fetcher).toHaveBeenCalledTimes(2);
	});

	it('uses Tiingo IEX quotes for display but excludes them from stock execution',async()=>{
		const fetcher=vi.fn().mockResolvedValue(new Response(JSON.stringify([{
			ticker:'AAPL',timestamp:new Date().toISOString(),quoteTimestamp:new Date().toISOString(),
			last:192.5,prevClose:190,bidPrice:192.4,askPrice:192.6,
		}]),{status:200}));
		vi.stubGlobal('fetch',fetcher);
		const keys={
			twelveDataApiKey:'',twelveDataBaseUrl:'https://api.twelvedata.com',
			tiingoApiKey:'tiingo-stock-fallback-key',productionLicenseConfirmed:false,
		};

		await expect(getConfiguredMarketQuote(getMarketAsset('AAPL')!,keys))
			.resolves.toMatchObject({source:'Tiingo',providerFeed:'IEX',bid:192.4,ask:192.6});
		await expect(getConfiguredMarketQuote(getMarketAsset('AAPL')!,keys,{requireExecutable:true}))
			.resolves.toBeNull();
		expect(fetcher).toHaveBeenCalledOnce();
	});

	it('keeps in-flight quote deduplication after the result-cache TTL elapses',async()=>{
		const key='twelve-inflight-quote-cache-key';
		let resolveFetch!:(response:Response)=>void;
		const fetcher=vi.fn(()=>new Promise<Response>(resolve=>{resolveFetch=resolve}));
		vi.stubGlobal('fetch',fetcher);
		const providers={twelveDataApiKey:key,twelveDataBaseUrl:'https://api.twelvedata.com',productionLicenseConfirmed:false};
		const asset=getMarketAsset('AAPL')!;

		try{
			vi.useFakeTimers();
			const first=getConfiguredMarketQuote(asset,providers);
			expect(fetcher).toHaveBeenCalledOnce();
			vi.setSystemTime(Date.now()+16_000);
			const second=getConfiguredMarketQuote(asset,providers);
			expect(fetcher).toHaveBeenCalledOnce();
			resolveFetch(new Response(JSON.stringify({
				close:'192.5',previous_close:'190',change:'2.5',percent_change:'1.3158',timestamp:Math.floor(Date.now()/1000),
			}),{status:200}));

			const quotes=await Promise.all([first,second]);
			expect(quotes[0]).toEqual(quotes[1]);
			expect(quotes[0]).toMatchObject({price:192.5,source:'Twelve Data'});
		}finally{
			vi.useRealTimers();
		}
	});

	it('reuses fresh provider quotes for thirty seconds to limit repeated API calls',async()=>{
		const key='twelve-quote-cache-window-key';
		const fetcher=vi.fn(async()=>new Response(JSON.stringify({
			close:'192.5',previous_close:'190',change:'2.5',percent_change:'1.3158',timestamp:Math.floor(Date.now()/1000),
		}),{status:200}));
		vi.stubGlobal('fetch',fetcher);
		const providers={twelveDataApiKey:key,twelveDataBaseUrl:'https://api.twelvedata.com',productionLicenseConfirmed:false};
		const asset=getMarketAsset('AAPL')!;
		let elapsed=100_000;
		const clock=vi.spyOn(performance,'now').mockImplementation(()=>elapsed);

		try{
			vi.useFakeTimers();
			await getConfiguredMarketQuote(asset,providers);
			elapsed+=20_000;
			vi.advanceTimersByTime(1_000);
			await getConfiguredMarketQuote(asset,providers);
			expect(fetcher).toHaveBeenCalledOnce();

			elapsed+=11_000;
			vi.advanceTimersByTime(1_000);
			await getConfiguredMarketQuote(asset,providers);
			expect(fetcher).toHaveBeenCalledTimes(2);
		}finally{
			vi.useRealTimers();
			clock.mockRestore();
		}
	});

	it('reuses daily chart history across normal refreshes to avoid redundant provider calls',async()=>{
		const key='history-cache-secret-unique';
		const pastDate=new Date(Date.now()-60_000).toISOString().replace('T',' ').slice(0,19);
		const fetcher=vi.fn().mockResolvedValue(new Response(JSON.stringify({values:[
			{datetime:pastDate,open:'190',high:'192',low:'189',close:'191',volume:'100'},
		]}),{status:200}));
		vi.stubGlobal('fetch',fetcher);
		const asset=getMarketAsset('AAPL')!;
		const providers={twelveDataApiKey:key,twelveDataBaseUrl:'https://api.twelvedata.com',productionLicenseConfirmed:true};
		try{
			vi.useFakeTimers();
			const first=await getConfiguredMarketHistory(asset,'1d',providers);
			vi.advanceTimersByTime(90_000);
			const refreshed=await getConfiguredMarketHistory(asset,'1d',providers);
			expect(first?.candles).toHaveLength(1);
			expect(refreshed?.candles).toEqual(first?.candles);
			expect(fetcher).toHaveBeenCalledOnce();
		}finally{
			vi.useRealTimers();
		}
	});

	it('refreshes one-minute history shortly after its candle interval rolls over',async()=>{
		const key='one-minute-history-refresh-key';
		const pastDate=new Date(Date.now()-60_000).toISOString().replace('T',' ').slice(0,19);
		const fetcher=vi.fn().mockResolvedValue(new Response(JSON.stringify({values:[
			{datetime:pastDate,open:'190',high:'192',low:'189',close:'191',volume:'100'},
		]}),{status:200}));
		vi.stubGlobal('fetch',fetcher);
		const providers={twelveDataApiKey:key,twelveDataBaseUrl:'https://api.twelvedata.com',productionLicenseConfirmed:true};
		try{
			vi.useFakeTimers();
			await getConfiguredMarketHistory(getMarketAsset('AAPL')!,'1m',providers);
			await getConfiguredMarketHistory(getMarketAsset('AAPL')!,'1m',providers);
			expect(fetcher).toHaveBeenCalledOnce();

			vi.setSystemTime(Date.now()+16_000);
			await getConfiguredMarketHistory(getMarketAsset('AAPL')!,'1m',providers);

			expect(fetcher).toHaveBeenCalledTimes(2);
		}finally{
			vi.useRealTimers();
		}
	});

	it('deduplicates concurrent historical candle requests',async()=>{
		const key='concurrent-history-request-key';
		const pastDate=new Date(Date.now()-60_000).toISOString().replace('T',' ').slice(0,19);
		let resolveFetch!:(response:Response)=>void;
		const fetcher=vi.fn(()=>new Promise<Response>(resolve=>{resolveFetch=resolve}));
		vi.stubGlobal('fetch',fetcher);
		const providers={twelveDataApiKey:key,twelveDataBaseUrl:'https://api.twelvedata.com',productionLicenseConfirmed:true};

		const first=getConfiguredMarketHistory(getMarketAsset('AAPL')!,'1m',providers);
		const second=getConfiguredMarketHistory(getMarketAsset('AAPL')!,'1m',providers);
		expect(fetcher).toHaveBeenCalledOnce();
		resolveFetch(new Response(JSON.stringify({values:[
			{datetime:pastDate,open:'190',high:'192',low:'189',close:'191',volume:'100'},
		]}),{status:200}));

		const histories=await Promise.all([first,second]);
		expect(histories[0]?.candles).toEqual(histories[1]?.candles);
		expect(fetcher).toHaveBeenCalledOnce();
	});

	it('builds requested three-minute candles from provider one-minute OHLCV without losing volume',async()=>{
		const key='three-minute-history-key';
		const firstMinute=Math.floor((Date.now()-6*60_000)/180_000)*180_000;
		const minute=(offset:number)=>new Date(firstMinute+offset*60_000).toISOString().replace('T',' ').slice(0,19);
		const fetcher=vi.fn().mockResolvedValue(new Response(JSON.stringify({values:[
			{datetime:minute(0),open:'190',high:'192',low:'189',close:'191',volume:'100'},
			{datetime:minute(1),open:'191',high:'193',low:'190',close:'192',volume:'120'},
			{datetime:minute(2),open:'192',high:'194',low:'191',close:'193',volume:'80'},
		]}),{status:200}));
		vi.stubGlobal('fetch',fetcher);

		await expect(getConfiguredMarketHistory(getMarketAsset('AAPL')!,'3m',{
			twelveDataApiKey:key,twelveDataBaseUrl:'https://api.twelvedata.com',productionLicenseConfirmed:true,
		})).resolves.toMatchObject({
			source:'Twelve Data',
			candles:[{
				time:firstMinute/1000,open:190,high:194,low:189,close:193,volume:300,
			}],
		});
		expect(String(fetcher.mock.calls[0][0])).toContain('interval=1min');
	});

	it('uses Binance OHLCV candles for supported crypto history and records exchange provenance',async()=>{
		const openTime=Date.now()-60_000;
		const fetcher=vi.fn().mockResolvedValue(new Response(JSON.stringify([
			[openTime,'67000','67100','66900','67050','12.5',openTime+59_999,'837500','100','6','402000','0'],
		]),{status:200}));
		vi.stubGlobal('fetch',fetcher);
		const asset=getMarketAsset('BTC')!;
		const result=await getConfiguredMarketHistory({...asset,ticker:'BTC-USDT',currency:'USDT'},'1m',{
			twelveDataApiKey:'',twelveDataBaseUrl:'https://api.twelvedata.com',
			binanceApiKey:'binance-history-test-key',productionLicenseConfirmed:false,
		});

		expect(result).toMatchObject({
			source:'Binance',exchange:'BINANCE',isStale:false,
			candles:[{open:67_000,high:67_100,low:66_900,close:67_050,volume:12.5}],
		});
		expect(String(fetcher.mock.calls[0][0])).toContain('symbol=BTCUSDT');
		expect(fetcher.mock.calls[0][1]?.headers).toMatchObject({'X-MBX-APIKEY':'binance-history-test-key'});
		expect(JSON.stringify(result)).not.toContain('binance-history-test-key');
	});

	it('does not use Binance USDT candles as BTC/USD history',async()=>{
		const fetcher=vi.fn();
		vi.stubGlobal('fetch',fetcher);

		await expect(getConfiguredMarketHistory(getMarketAsset('BTC')!,'1m',{
			twelveDataApiKey:'',twelveDataBaseUrl:'https://api.twelvedata.com',
			binanceApiKey:'binance-history-test-key',productionLicenseConfirmed:false,
		})).resolves.toBeNull();
		expect(fetcher).not.toHaveBeenCalled();
	});

	it('prioritizes chart history ahead of market quote requests',async()=>{
		const key='priority-test-key';
		const pastDate=new Date(Date.now()-60_000).toISOString().replace('T',' ').slice(0,19);
		vi.stubGlobal('fetch',vi.fn(async(input:RequestInfo|URL)=>{
			const isQuote=String(input).includes('/quote?');
			return new Response(JSON.stringify(isQuote?{
				close:'192.5',previous_close:'190',change:'2.5',percent_change:'1.3158',timestamp:1793893800,
			}:{values:[{datetime:pastDate,open:'190',high:'192',low:'189',close:'191',volume:'100'}]}),{status:200});
		}));
		const providers={twelveDataApiKey:key,twelveDataBaseUrl:'https://api.twelvedata.com',productionLicenseConfirmed:true};

		await getConfiguredMarketQuote(getMarketAsset('AAPL')!,providers);
		await getConfiguredMarketHistory(getMarketAsset('BTC')!,'1m',providers);

		expect(scheduler.priorities).toEqual([5,0]);
	});

	it('reports Twelve Data connected only after an authenticated request and redacts keys',async()=>{
		const key='twelve-readiness-secret';
		vi.stubGlobal('fetch',vi.fn().mockResolvedValue(new Response(JSON.stringify({
			close:'190',previous_close:'188',change:'2',percent_change:'1.06',timestamp:1793893800,
		}),{status:200})));
		const readiness=await getMarketProviderReadiness({
			twelveDataApiKey:key,twelveDataBaseUrl:'https://api.twelvedata.com',productionLicenseConfirmed:false,
		});
		const twelveData=readiness.find(provider=>provider.id==='twelveData');

		expect(readiness).toHaveLength(7);
		expect(readiness.filter(provider=>provider.configured)).toHaveLength(1);
		expect(twelveData).toMatchObject({configured:true,status:'STALE_DATA'});
		expect(twelveData?.responseTimeMs).toEqual(expect.any(Number));
		expect(JSON.stringify(readiness)).not.toContain(key);
	});

	it('keeps rate-limited providers in cooldown and reports measured latency',async()=>{
		const key='twelve-rate-limit-test-key';
		const fetcher=vi.fn().mockResolvedValue(new Response('rate limited',{status:429,headers:{'retry-after':'60'}}));
		vi.stubGlobal('fetch',fetcher);
		const providers={twelveDataApiKey:key,twelveDataBaseUrl:'https://api.twelvedata.com',productionLicenseConfirmed:false};

		const first=await getMarketProviderReadiness(providers);
		const second=await getMarketProviderReadiness(providers);
		expect(first.find(provider=>provider.id==='twelveData')).toMatchObject({status:'ERROR',errorCode:'RATE_LIMITED'});
		const twelveData=second.find(provider=>provider.id==='twelveData');

		expect(twelveData).toMatchObject({configured:true,status:'ERROR',errorCode:'RATE_LIMITED'});
		expect(twelveData?.responseTimeMs).toEqual(expect.any(Number));
		expect(fetcher).toHaveBeenCalledOnce();
	});

	it('backs off rate-limited providers for at least one minute',async()=>{
		const key='fmp-rate-limit-backoff-test-key';
		const fetcher=vi.fn().mockResolvedValue(new Response('rate limited',{status:429}));
		vi.stubGlobal('fetch',fetcher);
		const providers={
			twelveDataApiKey:'',twelveDataBaseUrl:'https://api.twelvedata.com',
			fmpApiKey:key,productionLicenseConfirmed:false,
		};

		try{
			vi.useFakeTimers();
			await getMarketProviderReadiness(providers);
			vi.setSystemTime(Date.now()+30_001);
			await getMarketProviderReadiness(providers);

			expect(fetcher).toHaveBeenCalledOnce();
		}finally{
			vi.useRealTimers();
		}
	});

	it('stops already queued requests after a provider rate limit',async()=>{
		scheduler.serial=true;
		const fetcher=vi.fn().mockResolvedValue(new Response('rate limited',{status:429}));
		vi.stubGlobal('fetch',fetcher);
		const providers={
			twelveDataApiKey:'twelve-queued-rate-limit-test-key',twelveDataBaseUrl:'https://api.twelvedata.com',
			productionLicenseConfirmed:false,
		};

		await Promise.all([
			getConfiguredMarketQuote(getMarketAsset('AAPL')!,providers),
			getConfiguredMarketQuote(getMarketAsset('MSFT')!,providers),
		]);

		expect(fetcher).toHaveBeenCalledOnce();
	});

	it('recovers after the provider circuit cooldown expires',async()=>{
		const key='twelve-recovery-test-key';
		const fetcher=vi.fn()
			.mockResolvedValueOnce(new Response(JSON.stringify({code:401,status:'error',message:'invalid api key'}),{status:200}))
			.mockResolvedValueOnce(new Response(JSON.stringify({
				close:'192.5',previous_close:'190',change:'2.5',percent_change:'1.3158',timestamp:Math.floor(Date.now()/1000),
			}),{status:200}));
		vi.stubGlobal('fetch',fetcher);
		const providers={twelveDataApiKey:key,twelveDataBaseUrl:'https://api.twelvedata.com',productionLicenseConfirmed:false};

		try{
			vi.useFakeTimers();
			await expect(getConfiguredMarketQuote(getMarketAsset('AAPL')!,providers)).resolves.toBeNull();
			expect(fetcher).toHaveBeenCalledOnce();
			vi.setSystemTime(Date.now()+30_001);
			await expect(getConfiguredMarketQuote(getMarketAsset('AAPL')!,providers)).resolves.toMatchObject({
				price:192.5,source:'Twelve Data',
			});
			expect(fetcher).toHaveBeenCalledTimes(2);
		}finally{
			vi.useRealTimers();
		}
	});

	it('retries timed-out providers and continues through every eligible configured quote source',async()=>{
		const fetcher=vi.fn().mockRejectedValue(new DOMException('request timed out','TimeoutError'));
		vi.stubGlobal('fetch',fetcher);
		const quote=await getConfiguredMarketQuote(getMarketAsset('AAPL')!,{
			twelveDataApiKey:'twelve-timeout-key',twelveDataBaseUrl:'https://api.twelvedata.com',
			finnhubApiKey:'finnhub-timeout-key',fmpApiKey:'fmp-timeout-key',alphaVantageApiKey:'alpha-timeout-key',
			productionLicenseConfirmed:false,
		});

		expect(quote).toBeNull();
		expect(fetcher).toHaveBeenCalledTimes(6);
	});

	it('requires the production license confirmation before provider requests',async()=>{
		vi.stubEnv('NODE_ENV','production');
		const fetcher=vi.fn();
		vi.stubGlobal('fetch',fetcher);

		await expect(getConfiguredMarketQuote(getMarketAsset('AAPL')!,{
			twelveDataApiKey:'',twelveDataBaseUrl:'https://api.twelvedata.com',productionLicenseConfirmed:false,
		})).resolves.toBeNull();
		expect(fetcher).not.toHaveBeenCalled();
	});

	it('does not fall back when no secondary provider is configured',async()=>{
		const fetcher=vi.fn().mockResolvedValue(new Response('unauthorized',{status:401}));
		vi.stubGlobal('fetch',fetcher);
		const warning=vi.spyOn(console,'warn').mockImplementation(()=>{});
		try{
			await expect(getConfiguredMarketQuote(getMarketAsset('AAPL')!,{
				twelveDataApiKey:'twelve-key',twelveDataBaseUrl:'https://api.twelvedata.com',productionLicenseConfirmed:false,
			})).resolves.toBeNull();
			expect(fetcher).toHaveBeenCalledOnce();
			expect(String(fetcher.mock.calls[0][0])).toContain('api.twelvedata.com/quote?symbol=AAPL');
			expect(warning).toHaveBeenCalledWith('[market-data] Provider request failed.',{
				provider:'Twelve Data',symbol:'AAPL',errorCode:'AUTHENTICATION_FAILED',httpStatus:401,
			});
			expect(JSON.stringify(warning.mock.calls)).not.toContain('twelve-key');
		}finally{
			warning.mockRestore();
		}
	});

	it('uses a configured Finnhub quote after Twelve Data fails',async()=>{
		const key='finnhub-fallback-secret';
		const fetcher=vi.fn(async(input:RequestInfo|URL,_init?:RequestInit)=>{
			if(String(input).includes('api.twelvedata.com')){
				return new Response('unauthorized',{status:401});
			}
			return new Response(JSON.stringify({
				c:192.5,d:2.5,dp:1.3158,pc:190,o:191,h:193,l:190,t:Math.floor(Date.now()/1000),
			}),{status:200});
		});
		vi.stubGlobal('fetch',fetcher);

		const quote=await getConfiguredMarketQuote(getMarketAsset('AAPL')!,{
			twelveDataApiKey:'twelve-fallback-test-key',twelveDataBaseUrl:'https://api.twelvedata.com',
			finnhubApiKey:key,productionLicenseConfirmed:false,
		});

		expect(quote).toMatchObject({price:192.5,source:'Finnhub'});
		expect(fetcher).toHaveBeenCalledTimes(2);
		expect(String(fetcher.mock.calls[1][0])).not.toContain(key);
		expect(fetcher.mock.calls[1][1]?.headers).toMatchObject({'X-Finnhub-Token':key});
		expect(JSON.stringify(quote)).not.toContain(key);
	});

	it('records material disagreement when failover switches providers',async()=>{
		const fetcher=vi.fn(async(input:RequestInfo|URL)=>{
			if(String(input).includes('api.twelvedata.com')){
				return new Response(JSON.stringify(fetcher.mock.calls.length===1?{
					close:'100',previous_close:'99',change:'1',percent_change:'1.01',timestamp:Math.floor(Date.now()/1000),
				}:{}),{status:fetcher.mock.calls.length===1?200:401});
			}
			return new Response(JSON.stringify({
				c:103,d:4,dp:4,pc:99,o:100,h:104,l:100,t:Math.floor(Date.now()/1000),
			}),{status:200});
		});
		vi.stubGlobal('fetch',fetcher);
		const warning=vi.spyOn(console,'warn').mockImplementation(()=>{});
		try{
			vi.useFakeTimers();
			const providers={
				twelveDataApiKey:'quote-discrepancy-twelve-key',
				twelveDataBaseUrl:'https://api.twelvedata.com',
				finnhubApiKey:'quote-discrepancy-finnhub-key',
				productionLicenseConfirmed:false,
			};
			await expect(getConfiguredMarketQuote(getMarketAsset('AAPL')!,providers)).resolves.toMatchObject({price:100,source:'Twelve Data'});
			vi.setSystemTime(Date.now()+31_000);
			await expect(getConfiguredMarketQuote(getMarketAsset('AAPL')!,providers)).resolves.toMatchObject({price:103,source:'Finnhub'});
			expect(warning.mock.calls.some(call=>call[0]==='[market-data] Material provider quote discrepancy.')).toBe(true);
		}finally{
			vi.useRealTimers();
			warning.mockRestore();
		}
	});

	it('keeps FMP out of live quotes while retaining its historical-candle route',async()=>{
		const timestamp=Date.now()-60_000;
		const fetcher=vi.fn().mockResolvedValue(new Response(JSON.stringify([{
			date:new Date(timestamp).toISOString(),open:5990,high:6001,low:5989,close:6000,volume:1000,
		}]),{status:200}));
		vi.stubGlobal('fetch',fetcher);
		const providers={
			twelveDataApiKey:'',twelveDataBaseUrl:'https://api.twelvedata.com',
			fmpApiKey:'fmp-index-test-key',productionLicenseConfirmed:false,
		};

		await expect(getConfiguredMarketQuote(getMarketAsset('SPX')!,providers)).resolves.toBeNull();
		await expect(getConfiguredMarketHistory(getMarketAsset('SPX')!,'1d',providers)).resolves.toMatchObject({
			source:'Financial Modeling Prep',candles:[{open:5990,high:6001,low:5989,close:6000}],
		});
		expect(fetcher).toHaveBeenCalledOnce();
	});

	it('uses FMP symbol search as reference-data fallback when Twelve Data is not configured',async()=>{
		const fetcher=vi.fn().mockResolvedValue(new Response(JSON.stringify([{
			symbol:'AAPL',name:'Apple Inc.',currency:'USD',exchangeShortName:'NASDAQ',type:'stock',
		}]),{status:200}));
		vi.stubGlobal('fetch',fetcher);

		await expect(getConfiguredMarketSearch('Apple',5,{
			twelveDataApiKey:'',twelveDataBaseUrl:'https://api.twelvedata.com',
			fmpApiKey:'fmp-reference-key',productionLicenseConfirmed:false,
		})).resolves.toMatchObject({
			source:'Financial Modeling Prep',
			results:[{symbol:'AAPL',name:'Apple Inc.',exchange:'NASDAQ',type:'stock'}],
		});
		expect(String(fetcher.mock.calls[0][0])).toContain('/stable/search-symbol?query=Apple');
	});

	it('uses Finnhub historical candles after Twelve Data fails without combining their rows',async()=>{
		const pastDate=new Date(Date.now()-60_000).toISOString().replace('T',' ').slice(0,19);
		const fetcher=vi.fn(async(input:RequestInfo|URL)=>{
			if(String(input).includes('api.twelvedata.com'))return new Response('unauthorized',{status:401});
			return new Response(JSON.stringify({
				s:'ok',t:[Math.floor(Date.parse(pastDate)/1000)],o:[190],h:[192],l:[189],c:[191],v:[100],
			}),{status:200});
		});
		vi.stubGlobal('fetch',fetcher);
		const warning=vi.spyOn(console,'warn').mockImplementation(()=>{});
		try{
			await expect(getConfiguredMarketHistory(getMarketAsset('AAPL')!,'1d',{
				twelveDataApiKey:'twelve-history-primary-key',
				twelveDataBaseUrl:'https://api.twelvedata.com',
				finnhubApiKey:'finnhub-history-secondary-key',
				productionLicenseConfirmed:false,
			})).resolves.toMatchObject({
				source:'Finnhub',exchange:'PROVIDER_DEFAULT',isStale:false,
				candles:[{open:190,high:192,low:189,close:191,volume:100}],
			});
			expect(fetcher).toHaveBeenCalledTimes(2);
			expect(String(fetcher.mock.calls[0][0])).toContain('api.twelvedata.com/time_series');
		}finally{
			warning.mockRestore();
		}
	});

	it('rejects invalid primary candles and fails over to a valid configured provider',async()=>{
		const pastDate=new Date(Date.now()-60_000).toISOString().replace('T',' ').slice(0,19);
		const fetcher=vi.fn(async(input:RequestInfo|URL)=>{
			if(String(input).includes('api.twelvedata.com')){
				return new Response(JSON.stringify({values:[
					{datetime:pastDate,open:'190',high:'189',low:'188',close:'191',volume:'100'},
				]}),{status:200});
			}
			return new Response(JSON.stringify({
				s:'ok',t:[Math.floor(Date.parse(pastDate)/1000)],o:[190],h:[192],l:[189],c:[191],v:[100],
			}),{status:200});
		});
		vi.stubGlobal('fetch',fetcher);
		const warning=vi.spyOn(console,'warn').mockImplementation(()=>{});
		try{
			await expect(getConfiguredMarketHistory(getMarketAsset('AAPL')!,'1d',{
				twelveDataApiKey:'twelve-invalid-history-key',
				twelveDataBaseUrl:'https://api.twelvedata.com',
				finnhubApiKey:'finnhub-valid-history-key',
				productionLicenseConfirmed:false,
			})).resolves.toMatchObject({source:'Finnhub',candles:[{close:191}]});
			expect(fetcher).toHaveBeenCalledTimes(2);
		}finally{
			warning.mockRestore();
		}
	});

	it('returns explicitly stale last-known history if every eligible source fails',async()=>{
		const key='last-known-stale-history-key';
		const pastDate=new Date(Date.now()-60_000).toISOString().replace('T',' ').slice(0,19);
		const fetcher=vi.fn()
			.mockResolvedValueOnce(new Response(JSON.stringify({values:[
				{datetime:pastDate,open:'190',high:'192',low:'189',close:'191',volume:'100'},
			]}),{status:200}))
			.mockResolvedValueOnce(new Response('unavailable',{status:503}))
			.mockResolvedValue(new Response('unavailable',{status:503}));
		vi.stubGlobal('fetch',fetcher);
		const providers={twelveDataApiKey:key,twelveDataBaseUrl:'https://api.twelvedata.com',productionLicenseConfirmed:false};
		const warning=vi.spyOn(console,'warn').mockImplementation(()=>{});
		try{
			vi.useFakeTimers();
			const fresh=await getConfiguredMarketHistory(getMarketAsset('AAPL')!,'1d',providers);
			vi.setSystemTime(Date.now()+301_000);
			const pending=getConfiguredMarketHistory(getMarketAsset('AAPL')!,'1d',providers);
			await vi.runAllTimersAsync();
			const stale=await pending;
			expect(fresh?.isStale).toBe(false);
			expect(stale).toMatchObject({source:'Twelve Data',isStale:true,candles:fresh?.candles});
		}finally{
			vi.useRealTimers();
			warning.mockRestore();
		}
	});

	it('keeps Twelve Data history cache identities separate by exchange',async()=>{
		const pastDate=new Date(Date.now()-60_000).toISOString().replace('T',' ').slice(0,19);
		const fetcher=vi.fn().mockResolvedValue(new Response(JSON.stringify({values:[
			{datetime:pastDate,open:'190',high:'192',low:'189',close:'191',volume:'100'},
		]}),{status:200}));
		vi.stubGlobal('fetch',fetcher);
		const asset=getMarketAsset('AAPL')!;
		const providers={twelveDataApiKey:'exchange-history-cache-key',twelveDataBaseUrl:'https://api.twelvedata.com',productionLicenseConfirmed:true};

		await getConfiguredMarketHistory({...asset,exchange:'NASDAQ'},'1d',providers);
		await getConfiguredMarketHistory({...asset,exchange:'NYSE'},'1d',providers);

		expect(fetcher).toHaveBeenCalledTimes(2);
		expect(String(fetcher.mock.calls[0][0])).toContain('exchange=NASDAQ');
		expect(String(fetcher.mock.calls[1][0])).toContain('exchange=NYSE');
	});

	it('does not make provider requests when Twelve Data is not configured',async()=>{
		const fetcher=vi.fn();
		vi.stubGlobal('fetch',fetcher);
		await expect(getConfiguredMarketQuote(getMarketAsset('SPX')!,{
			twelveDataApiKey:'',twelveDataBaseUrl:'https://api.twelvedata.com',productionLicenseConfirmed:false,
		})).resolves.toBeNull();
		expect(fetcher).not.toHaveBeenCalled();
	});

	it('does not request index symbols from Twelve Data',async()=>{
		const fetcher=vi.fn();
		vi.stubGlobal('fetch',fetcher);

		await expect(getConfiguredMarketQuote(getMarketAsset('SPX')!,{
			twelveDataApiKey:'twelve-index-test-key',twelveDataBaseUrl:'https://api.twelvedata.com',
			productionLicenseConfirmed:false,
		})).resolves.toBeNull();

		expect(fetcher).not.toHaveBeenCalled();
	});

	it('does not request Alpha Vantage quote snapshots for crypto assets',async()=>{
		const fetcher=vi.fn();
		vi.stubGlobal('fetch',fetcher);

		await expect(getConfiguredMarketQuote(getMarketAsset('BTC')!,{
			twelveDataApiKey:'',twelveDataBaseUrl:'https://api.twelvedata.com',
			alphaVantageApiKey:'alpha-crypto-quote-test-key',productionLicenseConfirmed:false,
		})).resolves.toBeNull();

		expect(fetcher).not.toHaveBeenCalled();
	});

	it('cools down a provider after a symbol-specific rejection',async()=>{
		const fetcher=vi.fn().mockResolvedValue(new Response(JSON.stringify({
			code:404,status:'error',message:'No data found for the symbol',
		}),{status:200}));
		vi.stubGlobal('fetch',fetcher);
		const warning=vi.spyOn(console,'warn').mockImplementation(()=>{});
		const providers={
			twelveDataApiKey:'twelve-symbol-cooldown-test-key',
			twelveDataBaseUrl:'https://api.twelvedata.com',
			productionLicenseConfirmed:false,
		};

		try{
			await getConfiguredMarketQuote(getMarketAsset('AAPL')!,providers);
			await getConfiguredMarketQuote(getMarketAsset('AAPL')!,providers);

			expect(fetcher).toHaveBeenCalledOnce();
			expect(warning).toHaveBeenCalledOnce();
		}finally{
			warning.mockRestore();
		}
	});
});
