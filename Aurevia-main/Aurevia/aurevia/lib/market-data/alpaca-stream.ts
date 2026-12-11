import {MARKET_ASSETS,type LiveMarketAsset} from '@/lib/live-market';

const maximumReconnectDelayMs=60_000;
const silenceLimitMs=120_000;
const monitorIntervalMs=15_000;

export type AlpacaPriceTick={
	symbol:string;
	price:number;
	bid:number;
	ask:number;
	updatedAt:string;
	source:'Alpaca';
	feed:'iex'|'sip'|'crypto';
};

type StreamSocket=Pick<WebSocket,'readyState'|'send'|'close'>&{
	onopen:((event:Event)=>void)|null;
	onmessage:((event:MessageEvent)=>void)|null;
	onclose:((event:CloseEvent)=>void)|null;
	onerror:((event:Event)=>void)|null;
};

type StreamOptions={
	apiKey:string;
	apiSecret:string;
	feed:'iex'|'sip';
	onPrice:(tick:AlpacaPriceTick)=>void;
	createSocket?:(url:string)=>StreamSocket;
};

type StreamHealth={
	status:'NOT_CONFIGURED'|'CONNECTING'|'CONNECTED'|'SUBSCRIBED'|'SILENT'|'ERROR'|'DISCONNECTED';
	feed:'iex'|'sip';
	lastConnectedAt:string|null;
	lastMessageAt:string|null;
	latestQuoteTimestamp:string|null;
	lastFailureReason:string|null;
	reconnectCount:number;
};

const latestTicks=new Map<string,AlpacaPriceTick>();
const connectionHealth:Record<'stocks'|'crypto',StreamHealth>={
	stocks:{status:'NOT_CONFIGURED',feed:'iex',lastConnectedAt:null,lastMessageAt:null,latestQuoteTimestamp:null,lastFailureReason:null,reconnectCount:0},
	crypto:{status:'NOT_CONFIGURED',feed:'iex',lastConnectedAt:null,lastMessageAt:null,latestQuoteTimestamp:null,lastFailureReason:null,reconnectCount:0},
};

function providerSymbol(asset:LiveMarketAsset){
	return asset.type==='CRYPTO'?asset.ticker.replace('-', '/'):asset.ticker;
}

function symbolMap(assets:LiveMarketAsset[]){
	return new Map(assets.map(asset=>[providerSymbol(asset).toUpperCase(),asset]));
}

function finite(value:unknown){
	if(typeof value==='number'&&Number.isFinite(value))return value;
	if(typeof value==='string'&&value.trim()!==''){
		const parsed=Number(value);
		if(Number.isFinite(parsed))return parsed;
	}
	return null;
}

function statusMessage(value:unknown){
	if(!value||typeof value!=='object'||Array.isArray(value))return null;
	const row=value as Record<string,unknown>;
	if(row.T==='success'&&row.msg==='authenticated')return 'AUTHENTICATED';
	if(row.T==='success'&&row.msg==='connected')return 'CONNECTED';
	if(row.T==='subscription')return 'SUBSCRIBED';
	if(row.T==='error'){
		const code=finite(row.code);
		return code===401||code===403?'AUTHENTICATION_FAILED':'PROVIDER_REJECTED';
	}
	return null;
}

function tickFromMessage(value:unknown,symbols:Map<string,LiveMarketAsset>,feed:'iex'|'sip'|'crypto'):AlpacaPriceTick|null{
	if(!value||typeof value!=='object'||Array.isArray(value))return null;
	const row=value as Record<string,unknown>;
	if(row.T!=='q'||typeof row.S!=='string')return null;
	const asset=symbols.get(row.S.toUpperCase());
	const bid=finite(row.bp),ask=finite(row.ap);
	const updatedAt=typeof row.t==='string'?Date.parse(row.t):Number.NaN;
	if(!asset||bid===null||ask===null||bid<=0||ask<=0||ask<bid||!Number.isFinite(updatedAt)||
		updatedAt>Date.now()+5_000||Date.now()-updatedAt>silenceLimitMs)return null;
	return {
		symbol:asset.id,price:(bid+ask)/2,bid,ask,
		updatedAt:new Date(updatedAt).toISOString(),source:'Alpaca',feed,
	};
}

export function getLatestAlpacaPrice(asset:LiveMarketAsset){
	const tick=latestTicks.get(asset.id);
	if(!tick)return null;
	const age=Date.now()-Date.parse(tick.updatedAt);
	return age>=-5_000&&age<=30_000?tick:null;
}

export function getAlpacaStreamHealth(){
	const latestQuoteTimestamp=[connectionHealth.stocks.latestQuoteTimestamp,connectionHealth.crypto.latestQuoteTimestamp]
		.filter((value):value is string=>Boolean(value))
		.sort((left,right)=>Date.parse(right)-Date.parse(left))[0]??null;
	return {
		status:connectionHealth.stocks.status==='ERROR'||connectionHealth.crypto.status==='ERROR'?'ERROR':
			connectionHealth.stocks.status==='SUBSCRIBED'||connectionHealth.crypto.status==='SUBSCRIBED'?'SUBSCRIBED':
			connectionHealth.stocks.status==='SILENT'||connectionHealth.crypto.status==='SILENT'?'SILENT':
			connectionHealth.stocks.status==='CONNECTED'||connectionHealth.crypto.status==='CONNECTED'?'CONNECTED':
			connectionHealth.stocks.status==='CONNECTING'||connectionHealth.crypto.status==='CONNECTING'?'CONNECTING':
			connectionHealth.stocks.status==='NOT_CONFIGURED'&&connectionHealth.crypto.status==='NOT_CONFIGURED'?'NOT_CONFIGURED':'DISCONNECTED',
		feed:connectionHealth.stocks.feed,
		stockStatus:connectionHealth.stocks.status,
		cryptoStatus:connectionHealth.crypto.status,
		lastConnectedAt:[connectionHealth.stocks.lastConnectedAt,connectionHealth.crypto.lastConnectedAt]
			.filter((value):value is string=>Boolean(value)).sort((left,right)=>Date.parse(right)-Date.parse(left))[0]??null,
		lastMessageAt:[connectionHealth.stocks.lastMessageAt,connectionHealth.crypto.lastMessageAt]
			.filter((value):value is string=>Boolean(value)).sort((left,right)=>Date.parse(right)-Date.parse(left))[0]??null,
		latestQuoteTimestamp,
		lastFailureReason:connectionHealth.stocks.lastFailureReason??connectionHealth.crypto.lastFailureReason,
		reconnectCount:connectionHealth.stocks.reconnectCount+connectionHealth.crypto.reconnectCount,
	};
}

export function startAlpacaPriceStream({apiKey,apiSecret,feed,onPrice,createSocket}:StreamOptions){
	if(!apiKey.trim()||!apiSecret.trim()||process.env.AUREVIA_E2E_DISABLE_EXTERNAL_MARKET_DATA==='1')return ()=>{};
	if(typeof globalThis.WebSocket!=='function'&&!createSocket){
		connectionHealth.stocks.status='ERROR';
		connectionHealth.crypto.status='ERROR';
		connectionHealth.stocks.lastFailureReason='WEBSOCKET_UNSUPPORTED';
		connectionHealth.crypto.lastFailureReason='WEBSOCKET_UNSUPPORTED';
		return ()=>{};
	}
	const openSocket=createSocket??((url:string)=>new WebSocket(url));
	const groups=[
		{
			key:'stocks' as const,
			assets:MARKET_ASSETS.filter(asset=>asset.type==='STOCK'),
			url:`wss://stream.data.alpaca.markets/v2/${feed}`,
		},
		{
			key:'crypto' as const,
			assets:MARKET_ASSETS.filter(asset=>asset.type==='CRYPTO'&&asset.currency==='USD'),
			url:'wss://stream.data.alpaca.markets/v1beta3/crypto/us',
		},
	];
	const cleanups:(()=>void)[]=[];
	for(const group of groups){
		const health=connectionHealth[group.key];
		health.feed=feed;
		let stopped=false;
		let socket:StreamSocket|null=null;
		let reconnectTimer:ReturnType<typeof setTimeout>|undefined;
		let monitorTimer:ReturnType<typeof setInterval>|undefined;
		let reconnectAttempts=0;
		let lastTickAt=0;
		let authenticated=false;
		const symbols=symbolMap(group.assets);

		const clearTimers=()=>{
			if(reconnectTimer!==undefined)clearTimeout(reconnectTimer);
			if(monitorTimer!==undefined)clearInterval(monitorTimer);
			reconnectTimer=undefined;
			monitorTimer=undefined;
		};
		const reconnect=()=>{
			if(stopped||reconnectTimer!==undefined)return;
			health.reconnectCount++;
			const delay=Math.min(1_000*2**Math.min(reconnectAttempts,6),maximumReconnectDelayMs);
			reconnectAttempts++;
			reconnectTimer=setTimeout(()=>{
				reconnectTimer=undefined;
				connect();
			},delay);
			reconnectTimer.unref?.();
		};
		const connect=()=>{
			if(stopped)return;
			health.status='CONNECTING';
			authenticated=false;
			try{
				const current=openSocket(group.url);
				socket=current;
				current.onopen=()=>{
					if(socket!==current||stopped)return;
					health.lastConnectedAt=new Date().toISOString();
					try{
						current.send(JSON.stringify({action:'auth',key:apiKey,secret:apiSecret}));
					}catch{
						health.lastFailureReason='WEBSOCKET_SEND_FAILED';
						current.close();
					}
					if(monitorTimer!==undefined)clearInterval(monitorTimer);
					monitorTimer=setInterval(()=>{
						if(!authenticated||!lastTickAt||Date.now()-lastTickAt<=silenceLimitMs)return;
						health.status='SILENT';
						health.lastFailureReason='STREAM_SILENT';
						current.close();
					},monitorIntervalMs);
					monitorTimer.unref?.();
				};
				current.onmessage=event=>{
					if(socket!==current||stopped||typeof event.data!=='string')return;
					health.lastMessageAt=new Date().toISOString();
					let payload:unknown;
					try{payload=JSON.parse(event.data)}catch{
						health.lastFailureReason='INVALID_STREAM_MESSAGE';
						return;
					}
					const messages=Array.isArray(payload)?payload:[payload];
					for(const message of messages){
						const messageStatus=statusMessage(message);
						if(messageStatus==='AUTHENTICATED'){
							authenticated=true;
							health.status='CONNECTED';
							health.lastFailureReason=null;
							reconnectAttempts=0;
							try{
								current.send(JSON.stringify({action:'subscribe',quotes:group.assets.map(providerSymbol)}));
							}catch{
								health.lastFailureReason='WEBSOCKET_SEND_FAILED';
								current.close();
							}
						}else if(messageStatus==='SUBSCRIBED'){
							health.status='SUBSCRIBED';
						}else if(messageStatus==='AUTHENTICATION_FAILED'||messageStatus==='PROVIDER_REJECTED'){
							health.status='ERROR';
							health.lastFailureReason=messageStatus;
							stopped=true;
							current.close();
							return;
						}
						const tick=tickFromMessage(message,symbols,group.key==='crypto'?'crypto':feed);
						if(tick){
							lastTickAt=Date.now();
							latestTicks.set(tick.symbol,tick);
							health.latestQuoteTimestamp=tick.updatedAt;
							onPrice(tick);
						}
					}
				};
				current.onerror=()=>{
					if(socket===current&&!stopped){
						health.lastFailureReason='WEBSOCKET_CONNECTION_FAILED';
						current.close();
					}
				};
				current.onclose=()=>{
					if(socket!==current)return;
					socket=null;
					clearTimers();
					if(!stopped){
						health.status=health.lastFailureReason==='AUTHENTICATION_FAILED'?'ERROR':'DISCONNECTED';
						reconnect();
					}
				};
			}catch{
				health.status='DISCONNECTED';
				health.lastFailureReason='WEBSOCKET_CONNECTION_FAILED';
				reconnect();
			}
		};
		connect();
		cleanups.push(()=>{
			stopped=true;
			clearTimers();
			const current=socket;
			socket=null;
			if(current){
				current.onopen=null;
				current.onmessage=null;
				current.onerror=null;
				current.onclose=null;
				current.close();
			}
			health.status='DISCONNECTED';
		});
	}
	return ()=>cleanups.forEach(cleanup=>cleanup());
}
