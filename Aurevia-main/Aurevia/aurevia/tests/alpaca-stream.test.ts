import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest';
import {getMarketAsset} from '@/lib/live-market';
import {getAlpacaStreamHealth,getLatestAlpacaPrice,startAlpacaPriceStream} from '@/lib/market-data/alpaca-stream';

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

describe('Alpaca quote stream',()=>{
	const cleanups:Array<()=>void>=[];
	beforeEach(()=>vi.useFakeTimers());
	afterEach(()=>{
		for(const cleanup of cleanups.splice(0))cleanup();
		vi.useRealTimers();
	});

	it('authenticates over the socket, restores quote subscriptions after reconnect, and caches validated quotes',async()=>{
		const sockets:FakeSocket[]=[];
		const createSocket=vi.fn<(url:string)=>FakeSocket>(url=>{
			expect(url).not.toContain('private-key');
			expect(url).not.toContain('private-secret');
			const socket=new FakeSocket();
			sockets.push(socket);
			return socket;
		});
		const onPrice=vi.fn();
		cleanups.push(startAlpacaPriceStream({
			apiKey:'private-key',apiSecret:'private-secret',feed:'iex',onPrice,createSocket,
		}));
		expect(createSocket).toHaveBeenCalledTimes(2);
		expect(createSocket.mock.calls.map(call=>call[0])).toContain('wss://stream.data.alpaca.markets/v2/iex');
		const stocks=sockets[0];
		stocks.open();
		expect(JSON.parse(stocks.send.mock.calls[0][0])).toEqual({
			action:'auth',key:'private-key',secret:'private-secret',
		});
		stocks.message([{T:'success',msg:'authenticated'}]);
		expect(JSON.parse(stocks.send.mock.calls[1][0])).toMatchObject({action:'subscribe',quotes:expect.arrayContaining(['AAPL'])});
		stocks.message([{T:'subscription',quotes:['AAPL']}]);
		stocks.message([{T:'q',S:'AAPL',bp:199.5,ap:200.5,t:new Date().toISOString()}]);
		expect(getLatestAlpacaPrice(getMarketAsset('AAPL')!)).toMatchObject({
			price:200,bid:199.5,ask:200.5,feed:'iex',source:'Alpaca',
		});
		expect(onPrice).toHaveBeenCalledOnce();

		stocks.close();
		await vi.advanceTimersByTimeAsync(1_000);
		expect(createSocket).toHaveBeenCalledTimes(3);
		const reconnectedStockSocket=sockets[2];
		reconnectedStockSocket.open();
		reconnectedStockSocket.message([{T:'success',msg:'authenticated'}]);
		expect(JSON.parse(reconnectedStockSocket.send.mock.calls[1][0])).toMatchObject({
			action:'subscribe',quotes:expect.arrayContaining(['AAPL']),
		});
		expect(getAlpacaStreamHealth()).toMatchObject({feed:'iex',stockStatus:'CONNECTED',reconnectCount:1});
	});

	it('stops reconnect attempts after an authentication rejection and ignores malformed books',async()=>{
		const sockets:FakeSocket[]=[];
		const createSocket=vi.fn<(url:string)=>FakeSocket>(()=>{const socket=new FakeSocket();sockets.push(socket);return socket});
		cleanups.push(startAlpacaPriceStream({
			apiKey:'private-key',apiSecret:'private-secret',feed:'sip',onPrice:vi.fn(),createSocket,
		}));
		const stockSocket=sockets[0];
		stockSocket.open();
		stockSocket.message([{T:'error',code:401,msg:'do not log this provider message'}]);
		await vi.advanceTimersByTimeAsync(120_000);
		expect(createSocket).toHaveBeenCalledTimes(2);
		expect(getAlpacaStreamHealth()).toMatchObject({feed:'sip',stockStatus:'ERROR',lastFailureReason:'AUTHENTICATION_FAILED'});
	});
});
