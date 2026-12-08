import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest';
import {getMarketAsset} from '@/lib/live-market';
import {getLatestTwelveDataPrice,getTwelveDataStreamHealth,startTwelveDataPriceStream} from '@/lib/market-data/twelve-data-stream';
import {getConfiguredMarketQuote} from '@/lib/market-data/provider-manager';

vi.mock('bottleneck',()=>({
	default:class{
		static strategy={OVERFLOW:1};
		constructor(){}
		schedule<T>(_options:{priority:number},operation:()=>Promise<T>){return operation();}
	},
}));

class FakeSocket{
	readyState=0;
	onopen:((event:Event)=>void)|null=null;
	onmessage:((event:MessageEvent)=>void)|null=null;
	onclose:((event:CloseEvent)=>void)|null=null;
	onerror:((event:Event)=>void)|null=null;
	send=vi.fn<(data:string)=>void>();
	close=vi.fn(()=>{
		this.readyState=3;
		this.onclose?.(new CloseEvent('close'));
	});

	open(){
		this.readyState=1;
		this.onopen?.(new Event('open'));
	}

	message(data:unknown){
		this.onmessage?.(new MessageEvent('message',{data:JSON.stringify(data)}));
	}
}

describe('Twelve Data price stream',()=>{
	const cleanups:Array<()=>void>=[];

	beforeEach(()=>vi.useFakeTimers());
	afterEach(()=>{
		for(const cleanup of cleanups.splice(0))cleanup();
		vi.useRealTimers();
		vi.unstubAllEnvs();
	});

	it('subscribes with the server-only key and caches valid recent prices',()=>{
		const socket=new FakeSocket();
		const onPrice=vi.fn();
		const createSocket=vi.fn<(url:string)=>FakeSocket>(()=>socket);
		cleanups.push(startTwelveDataPriceStream({
			apiKey:'server-only-test-key',webSocketUrl:'wss://ws.twelvedata.com',onPrice,createSocket,
		}));
		expect(createSocket).toHaveBeenCalledOnce();
		expect(createSocket.mock.calls[0][0]).toContain('/v1/quotes/price?apikey=server-only-test-key');
		socket.open();
		const subscription=JSON.parse(socket.send.mock.calls[0][0]) as {action:string;params:{symbols:string}};
		expect(subscription.action).toBe('subscribe');
		expect(subscription.params.symbols).toContain('AAPL');

		socket.message({event:'price',symbol:'AAPL',price:'192.5',timestamp:Math.floor(Date.now()/1000),bid:'192.4',ask:'192.6',day_volume:'500'});
		const asset=getMarketAsset('AAPL')!;
		expect(onPrice).toHaveBeenCalledWith(expect.objectContaining({symbol:'AAPL',price:192.5,source:'Twelve Data'}));
		expect(getLatestTwelveDataPrice(asset)).toMatchObject({symbol:'AAPL',price:192.5,bid:192.4,ask:192.6,volume:500});
	});

	it('ignores malformed and stale prices and stops heartbeat and socket activity on cleanup',()=>{
		const socket=new FakeSocket();
		const onPrice=vi.fn();
		cleanups.push(startTwelveDataPriceStream({
			apiKey:'server-only-test-key',webSocketUrl:'wss://ws.twelvedata.com',onPrice,createSocket:()=>socket,
		}));
		socket.open();
		socket.message({event:'price',symbol:'AAPL',price:'not-a-price',timestamp:Math.floor(Date.now()/1000)});
		socket.message({event:'price',symbol:'AAPL',price:192.5,timestamp:Math.floor(Date.now()/1000)-600});
		expect(onPrice).not.toHaveBeenCalled();

		vi.advanceTimersByTime(10_000);
		expect(socket.send).toHaveBeenCalledTimes(2);
		cleanups[0]();
		cleanups.length=0;
		expect(socket.close).toHaveBeenCalledOnce();
		vi.advanceTimersByTime(30_000);
		expect(socket.send).toHaveBeenCalledTimes(2);
	});

	it('reconnects after a transient socket close with backoff',()=>{
		const random=vi.spyOn(Math,'random').mockReturnValue(0.5);
		const first=new FakeSocket();
		const second=new FakeSocket();
		const createSocket=vi.fn<(url:string)=>FakeSocket>()
			.mockReturnValueOnce(first)
			.mockReturnValueOnce(second);
		cleanups.push(startTwelveDataPriceStream({
			apiKey:'server-only-test-key',webSocketUrl:'wss://ws.twelvedata.com',onPrice:vi.fn(),createSocket,
		}));

		first.close();
		vi.advanceTimersByTime(4_999);
		expect(createSocket).toHaveBeenCalledOnce();
		vi.advanceTimersByTime(1);
		expect(createSocket).toHaveBeenCalledTimes(2);
		second.open();
		expect(JSON.parse(second.send.mock.calls[0][0])).toMatchObject({action:'subscribe'});
		random.mockRestore();
	});

	it('shares one connection for duplicate starts and fans out ticks to each listener',()=>{
		const socket=new FakeSocket();
		const firstListener=vi.fn();
		const secondListener=vi.fn();
		const createSocket=vi.fn<(url:string)=>FakeSocket>(()=>socket);
		const stopFirst=startTwelveDataPriceStream({
			apiKey:'shared-stream-key',webSocketUrl:'wss://ws.twelvedata.com',onPrice:firstListener,createSocket,
		});
		const stopDuplicate=startTwelveDataPriceStream({
			apiKey:'shared-stream-key',webSocketUrl:'wss://ws.twelvedata.com',onPrice:firstListener,
			createSocket:()=>new FakeSocket(),
		});
		const stopSecond=startTwelveDataPriceStream({
			apiKey:'shared-stream-key',webSocketUrl:'wss://ws.twelvedata.com',onPrice:secondListener,
			createSocket:()=>new FakeSocket(),
		});
		cleanups.push(stopFirst,stopDuplicate,stopSecond);
		socket.open();
		socket.message({event:'price',symbol:'AAPL',price:192.5,timestamp:Math.floor(Date.now()/1000)});
		stopDuplicate();
		socket.message({event:'price',symbol:'AAPL',price:192.6,timestamp:Math.floor(Date.now()/1000)});

		expect(createSocket).toHaveBeenCalledOnce();
		expect(firstListener).toHaveBeenCalledTimes(2);
		expect(secondListener).toHaveBeenCalledTimes(2);
		expect(getTwelveDataStreamHealth()).toMatchObject({status:'CONNECTED',activeSubscriptions:expect.any(Number)});
	});

	it('reconnects after the feed becomes silent',()=>{
		const first=new FakeSocket();
		const second=new FakeSocket();
		const createSocket=vi.fn<(url:string)=>FakeSocket>().mockReturnValueOnce(first).mockReturnValueOnce(second);
		const random=vi.spyOn(Math,'random').mockReturnValue(0.5);
		cleanups.push(startTwelveDataPriceStream({
			apiKey:'silent-stream-test-key',webSocketUrl:'wss://ws.twelvedata.com',onPrice:vi.fn(),createSocket,
		}));
		first.open();

		vi.advanceTimersByTime(45_000);
		expect(first.close).toHaveBeenCalledOnce();
		vi.advanceTimersByTime(5_000);
		expect(createSocket).toHaveBeenCalledTimes(2);
		expect(getTwelveDataStreamHealth().status).toBe('CONNECTING');
		random.mockRestore();
	});

	it('serves a fresh streamed quote first and falls back to REST when it expires',async()=>{
		const socket=new FakeSocket();
		const fetcher=vi.fn(async()=>new Response(JSON.stringify({
			close:'193',previous_close:'190',change:'3',percent_change:'1.58',timestamp:Math.floor(Date.now()/1000),
		}),{status:200}));
		vi.stubGlobal('fetch',fetcher);
		cleanups.push(startTwelveDataPriceStream({
			apiKey:'server-only-test-key',webSocketUrl:'wss://ws.twelvedata.com',onPrice:vi.fn(),createSocket:()=>socket,
		}));
		socket.open();
		socket.message({event:'price',symbol:'AAPL',price:'192.5',timestamp:Math.floor(Date.now()/1000)});
		const asset=getMarketAsset('AAPL')!;
		const providers={twelveDataApiKey:'server-only-test-key',twelveDataBaseUrl:'https://api.twelvedata.com',productionLicenseConfirmed:false};

		await expect(getConfiguredMarketQuote(asset,providers)).resolves.toMatchObject({
			price:192.5,source:'Twelve Data',changeKnown:false,
		});
		expect(fetcher).not.toHaveBeenCalled();

		vi.advanceTimersByTime(31_000);
		await expect(getConfiguredMarketQuote(asset,providers)).resolves.toMatchObject({price:193,source:'Twelve Data'});
		expect(fetcher).toHaveBeenCalledOnce();
	});

	it('retries rate-limited stream subscriptions with backoff and restores the subscription',()=>{
		const socket=new FakeSocket();
		const recoveredSocket=new FakeSocket();
		const random=vi.spyOn(Math,'random').mockReturnValue(0.5);
		const createSocket=vi.fn<(url:string)=>FakeSocket>().mockReturnValueOnce(socket).mockReturnValueOnce(recoveredSocket);
		const warn=vi.spyOn(console,'warn').mockImplementation(()=>{});
		cleanups.push(startTwelveDataPriceStream({
			apiKey:'server-only-test-key',webSocketUrl:'wss://ws.twelvedata.com',onPrice:vi.fn(),createSocket,
		}));
		socket.open();
		socket.message({event:'error',code:429,message:'sensitive provider response'});
		vi.advanceTimersByTime(4_999);
		expect(createSocket).toHaveBeenCalledOnce();
		vi.advanceTimersByTime(1);
		expect(createSocket).toHaveBeenCalledTimes(2);
		recoveredSocket.open();
		expect(JSON.parse(recoveredSocket.send.mock.calls[0][0])).toMatchObject({action:'subscribe'});
		expect(warn).toHaveBeenCalledWith(
			'[market-data] Twelve Data rejected the WebSocket request.',
			{errorCode:'PROVIDER_REQUEST_REJECTED',providerCode:'429'},
		);
		expect(JSON.stringify(warn.mock.calls)).not.toContain('sensitive provider response');
		warn.mockRestore();
		random.mockRestore();
	});

	it('never sends the API key to a non-Twelve Data WebSocket host',()=>{
		const createSocket=vi.fn<(url:string)=>FakeSocket>(()=>new FakeSocket());
		const warn=vi.spyOn(console,'warn').mockImplementation(()=>{});
		cleanups.push(startTwelveDataPriceStream({
			apiKey:'server-only-test-key',webSocketUrl:'wss://attacker.example',onPrice:vi.fn(),createSocket,
		}));
		expect(createSocket).not.toHaveBeenCalled();
		expect(warn).toHaveBeenCalledWith(
			'[market-data] Twelve Data WebSocket endpoint is invalid.',
			{errorCode:'INVALID_WEBSOCKET_ENDPOINT'},
		);
		warn.mockRestore();
	});
});
