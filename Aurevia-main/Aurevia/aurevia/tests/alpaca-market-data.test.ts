import {describe,expect,it,vi} from 'vitest';
import {AlpacaMarketDataProvider} from '@/lib/providers/alpaca-market-data';
import {getMarketAsset} from '@/lib/live-market';

const stock=getMarketAsset('AAPL')!;
const bitcoin=getMarketAsset('BTC')!;

describe('Alpaca market-data REST adapter',()=>{
	it('requests the explicitly configured stock feed with header authentication and a validated quote',async()=>{
		const key='alpaca-private-key';
		const secret='alpaca-private-secret';
		const fetcher=vi.fn().mockResolvedValue(new Response(JSON.stringify({symbol:'AAPL',quote:{
			S:'AAPL',bp:199.5,ap:200.5,bv:10,t:new Date().toISOString(),
		}}),{status:200}));
		const provider=new AlpacaMarketDataProvider({apiKey:key,apiSecret:secret,feed:'sip',fetcher});

		await expect(provider.getQuote(stock)).resolves.toMatchObject({
			asset:stock,price:200,bid:199.5,ask:200.5,source:'Alpaca',isStale:false,
		});
		const [url,options]=fetcher.mock.calls[0];
		expect(String(url)).toContain('/v2/stocks/AAPL/quotes/latest?feed=sip');
		expect(String(url)).not.toContain(key);
		expect(String(url)).not.toContain(secret);
		expect(options?.headers).toMatchObject({
			'APCA-API-KEY-ID':key,'APCA-API-SECRET-KEY':secret,
		});
	});

	it('maps only the requested USD cryptocurrency quote and rejects missing or crossed books',async()=>{
		const fetcher=vi.fn()
			.mockResolvedValueOnce(new Response(JSON.stringify({quotes:{'BTC/USD':{
				S:'BTC/USD',bp:67_000,ap:67_010,t:new Date().toISOString(),
			}}}),{status:200}))
			.mockResolvedValueOnce(new Response(JSON.stringify({quotes:{'BTC/USD':{
				S:'BTC/USD',bp:67_010,ap:67_000,t:new Date().toISOString(),
			}}}),{status:200}));
		const provider=new AlpacaMarketDataProvider({apiKey:'key',apiSecret:'secret',feed:'iex',fetcher});

		await expect(provider.getQuote(bitcoin)).resolves.toMatchObject({price:67_005,bid:67_000,ask:67_010});
		expect(String(fetcher.mock.calls[0][0])).toContain('symbols=BTC%2FUSD');
		await expect(provider.getQuote(bitcoin)).rejects.toMatchObject({code:'INVALID_PROVIDER_RESPONSE'});
	});

	it('retrieves native historical OHLCV bars for stocks and crypto without synthesizing candles',async()=>{
		const timestamp=new Date(Date.now()-60_000).toISOString();
		const fetcher=vi.fn()
			.mockResolvedValueOnce(new Response(JSON.stringify({bars:[{
				t:timestamp,o:199,h:201,l:198,c:200,v:500,
			}]}),{status:200}))
			.mockResolvedValueOnce(new Response(JSON.stringify({bars:{'BTC/USD':[{
				t:timestamp,o:67_000,h:67_100,l:66_900,c:67_050,v:12,
			}]}}),{status:200}));
		const provider=new AlpacaMarketDataProvider({apiKey:'key',apiSecret:'secret',feed:'iex',fetcher});
		const from=new Date(Date.now()-5*60_000).toISOString();
		const to=new Date().toISOString();

		await expect(provider.getHistory(stock,from,to,'1m')).resolves.toMatchObject([
			{open:199,high:201,low:198,close:200,volume:500},
		]);
		await expect(provider.getHistory(bitcoin,from,to,'1m')).resolves.toMatchObject([
			{open:67_000,high:67_100,low:66_900,close:67_050,volume:12},
		]);
		expect(String(fetcher.mock.calls[0][0])).toContain('/v2/stocks/AAPL/bars?');
		expect(String(fetcher.mock.calls[0][0])).toContain('timeframe=1Min');
		expect(String(fetcher.mock.calls[1][0])).toContain('/v1beta3/crypto/us/bars?');
	});

	it('maps authentication and rate-limit responses without leaking provider details',async()=>{
		const unauthorized=new AlpacaMarketDataProvider({
			apiKey:'private-key',apiSecret:'private-secret',feed:'iex',
			fetcher:vi.fn().mockResolvedValue(new Response('private provider response',{status:401})),
		});
		await expect(unauthorized.getQuote(stock)).rejects.toMatchObject({code:'AUTHENTICATION_FAILED',status:401});
		const rateLimited=new AlpacaMarketDataProvider({
			apiKey:'private-key',apiSecret:'private-secret',feed:'iex',
			fetcher:vi.fn().mockResolvedValue(new Response('private provider response',{status:429})),
		});
		await expect(rateLimited.getQuote(stock)).rejects.toMatchObject({code:'RATE_LIMITED',status:429});
	});
});
