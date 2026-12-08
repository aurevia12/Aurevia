'use client';

import {createContext,useContext,useEffect,useState,type ReactNode} from 'react';
import {useSession} from 'next-auth/react';
import {MARKET_UI_REFRESH_INTERVAL_MS,isExternalMarketDataSource,type MarketQuote} from '@/lib/live-market';
import {fetchWithTimeout} from '@/lib/client-fetch';

export type HomeMarketItem={id:string;symbol:string;name:string;price:number;change?:number;freshness:'live'|'delayed'|'stale';quote:MarketQuote};
export type HomeMarketDataStatus='AVAILABLE'|'PARTIAL'|'DELAYED'|'STALE'|'UNAVAILABLE';
type HomeMarketDataValue={
	markets:HomeMarketItem[];
	status:'loading'|'ready'|'error';
	marketDataStatus:HomeMarketDataStatus;
	updatedAt:number|null;
};

const marketSymbols=['DJI','SPX','NASDAQ','BTC','AAPL','MSFT','NVDA','AMZN','GOOGL','TSLA','EURGBP'].join(',');
const liveQuoteTimeoutMs=5_000;
const liveQuoteMaxAgeMs=60_000;
const staleQuoteMaxAgeMs=5*60_000;
const HomeMarketDataContext=createContext<HomeMarketDataValue|null>(null);

function updateHomeQuoteFreshness(item:HomeMarketItem,now:number):HomeMarketItem{
	const age=now-Date.parse(item.quote.updatedAt);
	const isStale=item.quote.isStale===true||!Number.isFinite(age)||age < -5_000||age>staleQuoteMaxAgeMs;
	return {
		...item,
		freshness:isStale?'stale':age>liveQuoteMaxAgeMs?'delayed':'live',
		quote:{
			...item.quote,
			isStale,
			...(isStale?{staleReason:item.quote.staleReason||'Quote is older than five minutes or has an invalid timestamp.'}:{}),
		},
	};
}

export function mapExternalHomeMarketQuotes(payload:unknown):HomeMarketItem[]{
	if(!payload||typeof payload!=='object'||Array.isArray(payload))return [];
	const quotes=(payload as {quotes?:unknown}).quotes;
	if(!Array.isArray(quotes))return [];
	const now=Date.now();
	return quotes.flatMap((item):HomeMarketItem[]=>{
		if(!item||typeof item!=='object'||Array.isArray(item)||!('price'in item))return [];
		const quote=item as MarketQuote;
		if(!isExternalMarketDataSource(quote.source)||!Number.isFinite(quote.price)||quote.price<=0||typeof quote.asset?.id!=='string')return [];
		const age=now-Date.parse(quote.updatedAt);
		const isStale=quote.isStale===true||!Number.isFinite(age)||age < -5_000||age>staleQuoteMaxAgeMs;
		return [{
			id:quote.asset.id,
			symbol:quote.asset.id,
			name:quote.asset.name||quote.asset.id,
			price:Number(quote.price),
			freshness:isStale?'stale':age>liveQuoteMaxAgeMs?'delayed':'live',
			...(quote.changeKnown===false?{}:{change:Number(quote.changePercent)/100}),
			quote:{
				...quote,
				isStale,
				...(isStale?{staleReason:quote.staleReason||'Quote is older than five minutes or has an invalid timestamp.'}:{}),
			},
		}];
	});
}

export function HomeMarketDataProvider({children}:{children:ReactNode}){
	const {status:sessionStatus}=useSession();
	const [data,setData]=useState<HomeMarketDataValue>({
		markets:[],
		status:'loading',
		marketDataStatus:'UNAVAILABLE',
		updatedAt:null,
	});

	useEffect(()=>{
		if(sessionStatus==='loading')return;
		let active=true;
		let refreshing=false;
		const controller=new AbortController();
		function preserveLastQuotes(){
			const now=Date.now();
			setData(current=>{
				const markets=current.markets.map(item=>updateHomeQuoteFreshness(item,now));
				return {
					...current,
					markets,
					status:'error',
					marketDataStatus:markets.some(item=>item.freshness==='stale')
						?'STALE':markets.length?'DELAYED':'UNAVAILABLE',
				};
			});
		}
		async function refresh(){
			if(refreshing||document.visibilityState==='hidden')return;
			refreshing=true;
			try{
				const response=await fetchWithTimeout(`/api/live-markets?symbols=${encodeURIComponent(marketSymbols)}`,{
					cache:'no-store',
					signal:controller.signal,
				},liveQuoteTimeoutMs);
				if(!response.ok)throw new Error(`External market quotes are unavailable (${response.status}).`);
				const payload=await response.json() as {quotes?:Array<MarketQuote|{asset?:{id?:string};error?:string}>;marketDataStatus?:string};
				const quoteEntries=payload.quotes??[];
				const quotes=mapExternalHomeMarketQuotes(payload);
				const reportedStatus=payload.marketDataStatus==='AVAILABLE'||payload.marketDataStatus==='PARTIAL'||payload.marketDataStatus==='STALE'?payload.marketDataStatus:'UNAVAILABLE';
				const marketDataStatus=reportedStatus==='UNAVAILABLE'||!quotes.length?'UNAVAILABLE'
					:quotes.some(item=>item.quote.isStale)?'STALE'
						:quotes.some(item=>item.freshness==='delayed')?'DELAYED'
						:reportedStatus==='PARTIAL'||quotes.length<quoteEntries.length?'PARTIAL':reportedStatus;
				if(quotes.length&&marketDataStatus!=='UNAVAILABLE'){
					if(!active)return;
					setData({
						markets:quotes,
						status:'ready',
						marketDataStatus,
						updatedAt:Date.now(),
					});
					return;
				}
				if(active)preserveLastQuotes();
			}catch{
				if(active)preserveLastQuotes();
			}finally{
				refreshing=false;
			}
		}

		void refresh();
		const timer=window.setInterval(()=>void refresh(),MARKET_UI_REFRESH_INTERVAL_MS);
		const onReconnect=()=>void refresh();
		document.addEventListener('visibilitychange',onReconnect);
		window.addEventListener('online',onReconnect);
		return()=>{
			active=false;
			controller.abort();
			window.clearInterval(timer);
			document.removeEventListener('visibilitychange',onReconnect);
			window.removeEventListener('online',onReconnect);
		};
	},[sessionStatus]);

	return <HomeMarketDataContext.Provider value={data}>{children}</HomeMarketDataContext.Provider>;
}

export function useHomeMarketData(){
	const data=useContext(HomeMarketDataContext);
	if(!data)throw new Error('useHomeMarketData must be used within HomeMarketDataProvider.');
	return data;
}
