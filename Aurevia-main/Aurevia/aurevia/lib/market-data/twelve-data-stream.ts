import {createHash} from 'node:crypto';
import {MARKET_ASSETS,type LiveMarketAsset} from '@/lib/live-market';
import {normalizeTwelveDataWebSocketUrl} from '@/lib/config/env';

const heartbeatIntervalMs=10_000;
const maximumReconnectDelayMs=60_000;
const connectionTimeoutMs=15_000;
const silentConnectionTimeoutMs=45_000;
const connectionRotationMs=23*60*60_000;
const maximumTickAgeMs=5*60_000;
const latestTickAgeMs=30_000;

export type TwelveDataPriceTick={
	symbol:string;
	price:number;
	updatedAt:string;
	source:'Twelve Data';
	bid:number|null;
	ask:number|null;
	volume:number|null;
};

const latestTicks=new Map<string,TwelveDataPriceTick>();
type ActiveStream={subscribers:Map<StreamOptions['onPrice'],number>;stop:()=>void};
const activeStreams=new Map<string,ActiveStream>();
let streamHealth:TwelveDataStreamHealth={
	status:'DISCONNECTED',activeSubscriptions:0,reconnectAttempts:0,lastMessageAt:null,lastPriceAt:null,latencyMs:null,freshness:'UNKNOWN',
};

export type TwelveDataStreamHealth={
	status:'CONNECTED'|'CONNECTING'|'RECONNECTING'|'DISCONNECTED'|'REJECTED';
	activeSubscriptions:number;
	reconnectAttempts:number;
	lastMessageAt:string|null;
	lastPriceAt:string|null;
	latencyMs:number|null;
	freshness:'FRESH'|'STALE'|'UNKNOWN';
};

type StreamSocket=Pick<WebSocket,'readyState'|'send'|'close'>&{
	onopen:((event:Event)=>void)|null;
	onmessage:((event:MessageEvent)=>void)|null;
	onclose:((event:CloseEvent)=>void)|null;
	onerror:((event:Event)=>void)|null;
};

type StreamOptions={
	apiKey:string;
	webSocketUrl:string;
	onPrice:(tick:TwelveDataPriceTick)=>void;
	createSocket?:(url:string)=>StreamSocket;
};

function providerSymbol(asset:LiveMarketAsset){
	if(asset.type==='FOREX'){
		const pair=asset.ticker.replace(/=X$/,'');
		return pair.length===6?`${pair.slice(0,3)}/${pair.slice(3)}`:pair;
	}
	if(asset.type==='CRYPTO')return asset.ticker.replace('-','/');
	return asset.ticker;
}

function normalizeSymbol(value:string){
	return value.toUpperCase().replace(/[^A-Z0-9]/g,'');
}

function createSymbolMap(){
	const symbols=new Map<string,LiveMarketAsset>();
	for(const asset of MARKET_ASSETS){
		if(!['STOCK','FOREX','CRYPTO'].includes(asset.type))continue;
		symbols.set(normalizeSymbol(providerSymbol(asset)),asset);
	}
	return symbols;
}

function finiteNumber(value:unknown){
	if(typeof value==='number'&&Number.isFinite(value))return value;
	if(typeof value==='string'&&value.trim()!==''){
		const number=Number(value);
		if(Number.isFinite(number))return number;
	}
	return null;
}

function tickFromMessage(message:unknown,symbols:Map<string,LiveMarketAsset>):TwelveDataPriceTick|null{
	if(!message||typeof message!=='object'||Array.isArray(message))return null;
	const data=message as Record<string,unknown>;
	if(data.event!=='price'||typeof data.symbol!=='string')return null;
	const asset=symbols.get(normalizeSymbol(data.symbol));
	const price=finiteNumber(data.price);
	const rawTimestamp=finiteNumber(data.timestamp);
	if(!asset||price===null||price<=0||rawTimestamp===null||rawTimestamp<=0)return null;
	const timestamp=rawTimestamp>10_000_000_000?rawTimestamp:rawTimestamp*1000;
	const age=Date.now()-timestamp;
	if(!Number.isFinite(timestamp)||age < -5_000||age>maximumTickAgeMs)return null;
	const bid=finiteNumber(data.bid);
	const ask=finiteNumber(data.ask);
	if((bid===null)!==(ask===null)||(bid!==null&&(bid<=0||ask===null||ask<=0||bid>ask)))return null;
	return {
		symbol:asset.id,price,updatedAt:new Date(timestamp).toISOString(),source:'Twelve Data',
		bid,ask,volume:finiteNumber(data.day_volume),
	};
}

export function getLatestTwelveDataPrice(asset:LiveMarketAsset){
	const tick=latestTicks.get(asset.id);
	if(!tick||Date.now()-Date.parse(tick.updatedAt)>latestTickAgeMs)return null;
	return tick;
}

export function getTwelveDataStreamHealth():TwelveDataStreamHealth{
	const lastPriceAge=streamHealth.lastPriceAt?Date.now()-Date.parse(streamHealth.lastPriceAt):null;
	return {
		...streamHealth,
		freshness:lastPriceAge===null?'UNKNOWN':lastPriceAge<=latestTickAgeMs?'FRESH':'STALE',
	};
}

function startStreamInstance({apiKey,createSocket}:StreamOptions,safeWebSocketUrl:string,subscribers:Map<StreamOptions['onPrice'],number>){
	const openSocket=createSocket??((url:string)=>new WebSocket(url));
	const symbols=createSymbolMap();
	const providerSymbols=[...new Set(MARKET_ASSETS
		.filter(asset=>['STOCK','FOREX','CRYPTO'].includes(asset.type))
		.map(providerSymbol))];
	let stopped=false;
	let socket:StreamSocket|null=null;
	let heartbeat:ReturnType<typeof setInterval>|undefined;
	let reconnect:ReturnType<typeof setTimeout>|undefined;
	let connectionTimeout:ReturnType<typeof setTimeout>|undefined;
	let silenceTimeout:ReturnType<typeof setTimeout>|undefined;
	let rotation:ReturnType<typeof setTimeout>|undefined;
	let reconnectAttempts=0;
	let openedAt=0;
	let providerRejected=false;

	const clearHeartbeat=()=>{
		if(heartbeat!==undefined)clearInterval(heartbeat);
		heartbeat=undefined;
	};
	const clearConnectionTimers=()=>{
		for(const timer of [connectionTimeout,silenceTimeout,rotation]){
			if(timer!==undefined)clearTimeout(timer);
		}
		connectionTimeout=undefined;
		silenceTimeout=undefined;
		rotation=undefined;
	};
	const scheduleReconnect=()=>{
		if(stopped||providerRejected||reconnect!==undefined)return;
		const baseDelay=Math.min(5_000*2**Math.min(reconnectAttempts,4),maximumReconnectDelayMs);
		const delay=Math.round(baseDelay*(0.8+Math.random()*0.4));
		reconnectAttempts++;
		streamHealth={...streamHealth,status:'RECONNECTING',activeSubscriptions:0,reconnectAttempts};
		reconnect=setTimeout(()=>{
			reconnect=undefined;
			connect();
		},delay);
		reconnect.unref?.();
	};
	const connect=()=>{
		if(stopped)return;
		streamHealth={...streamHealth,status:'CONNECTING',activeSubscriptions:0,reconnectAttempts};
		try{
			const url=new URL('/v1/quotes/price',safeWebSocketUrl);
			url.searchParams.set('apikey',apiKey);
			const current=openSocket(url.toString());
			socket=current;
			connectionTimeout=setTimeout(()=>{
				if(socket===current&&current.readyState!==1){
					console.warn('[market-data] Twelve Data WebSocket connection timed out.',{errorCode:'WEBSOCKET_CONNECT_TIMEOUT'});
					current.close();
				}
			},connectionTimeoutMs);
			connectionTimeout.unref?.();
			current.onopen=()=>{
				if(socket!==current||stopped)return;
				if(connectionTimeout!==undefined)clearTimeout(connectionTimeout);
				connectionTimeout=undefined;
				openedAt=Date.now();
				try{
					current.send(JSON.stringify({action:'subscribe',params:{symbols:providerSymbols.join(',')}}));
				}catch{
					current.close();
					return;
				}
				streamHealth={...streamHealth,status:'CONNECTED',activeSubscriptions:providerSymbols.length,reconnectAttempts};
				clearHeartbeat();
				const checkSilence=()=>{
					if(socket!==current||stopped)return;
					if(Date.now()-Date.parse(streamHealth.lastMessageAt??new Date().toISOString())>=silentConnectionTimeoutMs){
						console.warn('[market-data] Twelve Data WebSocket feed became silent.',{errorCode:'WEBSOCKET_FEED_SILENT'});
						current.close();
						return;
					}
					silenceTimeout=setTimeout(checkSilence,silentConnectionTimeoutMs);
					silenceTimeout.unref?.();
				};
				if(silenceTimeout!==undefined)clearTimeout(silenceTimeout);
				silenceTimeout=setTimeout(checkSilence,silentConnectionTimeoutMs);
				silenceTimeout.unref?.();
				rotation=setTimeout(()=>{
					if(socket===current&&!stopped){
						console.info('[market-data] Rotating the Twelve Data WebSocket connection.',{});
						current.close();
					}
				},connectionRotationMs+Math.round(Math.random()*5*60_000));
				rotation.unref?.();
				heartbeat=setInterval(()=>{
					if(current.readyState!==1)return;
					try{
						current.send(JSON.stringify({action:'heartbeat'}));
					}catch{
						current.close();
					}
				},heartbeatIntervalMs);
				heartbeat.unref?.();
			};
			current.onmessage=event=>{
				if(socket!==current||stopped||typeof event.data!=='string')return;
				try{
					const message=JSON.parse(event.data) as unknown;
					streamHealth={...streamHealth,lastMessageAt:new Date().toISOString()};
					if(silenceTimeout!==undefined)clearTimeout(silenceTimeout);
					silenceTimeout=setTimeout(()=>{
						if(socket===current&&!stopped&&Date.now()-Date.parse(streamHealth.lastMessageAt??'')>=silentConnectionTimeoutMs){
							console.warn('[market-data] Twelve Data WebSocket feed became silent.',{errorCode:'WEBSOCKET_FEED_SILENT'});
							current.close();
						}
					},silentConnectionTimeoutMs);
					silenceTimeout.unref?.();
					if(message&&typeof message==='object'&&!Array.isArray(message)){
						const response=message as Record<string,unknown>;
						if(response.event==='error'||response.status==='error'){
							const providerCode=typeof response.code==='number'&&Number.isInteger(response.code)
								?String(response.code)
								:typeof response.code==='string'&&/^[A-Z0-9_]{1,32}$/i.test(response.code)?response.code:undefined;
							providerRejected=providerCode!=='429'&&providerCode!=='RATE_LIMITED';
							streamHealth={...streamHealth,status:providerRejected?'REJECTED':'RECONNECTING',activeSubscriptions:0};
							console.warn('[market-data] Twelve Data rejected the WebSocket request.',{
								errorCode:'PROVIDER_REQUEST_REJECTED',...(providerCode?{providerCode}:{}),
							});
							current.close();
							return;
						}
					}
					const tick=tickFromMessage(message,symbols);
					if(tick){
						latestTicks.set(tick.symbol,tick);
						const latencyMs=Math.max(0,Date.now()-Date.parse(tick.updatedAt));
						streamHealth={...streamHealth,lastPriceAt:tick.updatedAt,latencyMs};
						for(const listener of subscribers.keys())listener(tick);
					}
				}catch{
					console.warn('[market-data] Ignored an invalid Twelve Data WebSocket message.',{errorCode:'INVALID_STREAM_MESSAGE'});
				}
			};
			current.onerror=()=>{
				if(socket===current&&!stopped)current.close();
			};
			current.onclose=()=>{
				if(socket!==current)return;
				socket=null;
				clearHeartbeat();
				clearConnectionTimers();
				if(openedAt>0&&Date.now()-openedAt>=60_000)reconnectAttempts=0;
				openedAt=0;
				if(!providerRejected)streamHealth={...streamHealth,status:'RECONNECTING',activeSubscriptions:0,reconnectAttempts};
				scheduleReconnect();
			};
		}catch{
			console.warn('[market-data] Twelve Data WebSocket connection failed.',{errorCode:'WEBSOCKET_CONNECTION_FAILED'});
			streamHealth={...streamHealth,status:'RECONNECTING',activeSubscriptions:0,reconnectAttempts};
			scheduleReconnect();
		}
	};

	connect();
	return ()=>{
		stopped=true;
		clearHeartbeat();
		clearConnectionTimers();
		if(reconnect!==undefined)clearTimeout(reconnect);
		reconnect=undefined;
		const current=socket;
		socket=null;
		if(current){
			current.onopen=null;
			current.onmessage=null;
			current.onerror=null;
			current.onclose=null;
			current.close();
		}
		streamHealth={...streamHealth,status:'DISCONNECTED',activeSubscriptions:0};
	};
}

export function startTwelveDataPriceStream(options:StreamOptions){
	const {apiKey,webSocketUrl,onPrice,createSocket}=options;
	if(!apiKey.trim()||process.env.AUREVIA_E2E_DISABLE_EXTERNAL_MARKET_DATA==='1')return ()=>{};
	const safeWebSocketUrl=normalizeTwelveDataWebSocketUrl(webSocketUrl);
	if(!safeWebSocketUrl){
		console.warn('[market-data] Twelve Data WebSocket endpoint is invalid.',{errorCode:'INVALID_WEBSOCKET_ENDPOINT'});
		return ()=>{};
	}
	if(typeof globalThis.WebSocket!=='function'&&!createSocket){
		console.warn('[market-data] Twelve Data WebSocket is unavailable.',{errorCode:'WEBSOCKET_UNSUPPORTED'});
		return ()=>{};
	}
	const key=createHash('sha256').update(`${apiKey}\n${safeWebSocketUrl}`).digest('hex');
	let active=activeStreams.get(key);
	if(!active){
		const subscribers=new Map<StreamOptions['onPrice'],number>([[onPrice,1]]);
		const stop=startStreamInstance(options,safeWebSocketUrl,subscribers);
		active={subscribers,stop};
		activeStreams.set(key,active);
	}else{
		active.subscribers.set(onPrice,(active.subscribers.get(onPrice)??0)+1);
	}
	let stopped=false;
	return ()=>{
		if(stopped)return;
		stopped=true;
		const current=activeStreams.get(key);
		if(!current)return;
		const subscriberCount=current.subscribers.get(onPrice)??0;
		if(subscriberCount<=1)current.subscribers.delete(onPrice);
		else current.subscribers.set(onPrice,subscriberCount-1);
		if(current.subscribers.size===0){
			activeStreams.delete(key);
			current.stop();
		}
	};
}
