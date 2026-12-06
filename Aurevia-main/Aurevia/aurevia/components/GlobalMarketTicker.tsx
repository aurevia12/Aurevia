'use client';

import {useEffect,useRef,useState,type CSSProperties} from 'react';
import {isExternalMarketDataSource,MARKET_UI_REFRESH_INTERVAL_MS,type MarketQuote} from '@/lib/live-market';
import {fetchWithTimeout} from '@/lib/client-fetch';

const symbols=['DJI','SPX','NASDAQ','BTC','AAPL','MSFT','NVDA','AMZN','GOOGL','TSLA','EURGBP'].join(',');

type MarketResult={quotes?:Array<MarketQuote|{error?:string}>;marketDataStatus?:string};
type TickerStatus='loading'|'ready'|'partial'|'stale'|'connection-error'|'unavailable';

function isQuote(value:MarketQuote|{error?:string}|undefined):value is MarketQuote{
	return !!value&&'price'in value&&Number.isFinite(value.price)&&isExternalMarketDataSource(value.source);
}

function sameQuotes(left:MarketQuote[],right:MarketQuote[]){
	return left.length===right.length&&left.every((quote,index)=>{
		const next=right[index];
		return quote.asset.id===next.asset.id&&quote.price===next.price&&quote.changePercent===next.changePercent
			&&quote.changeKnown===next.changeKnown&&quote.updatedAt===next.updatedAt&&quote.isStale===next.isStale
			&&quote.source===next.source;
	});
}

function quoteIsStale(quote:MarketQuote,now:number){
	const age=now-Date.parse(quote.updatedAt);
	return quote.isStale===true||!Number.isFinite(age)||age < -5_000||age>60_000;
}

export default function GlobalMarketTicker(){
	const tickerWindow=useRef<HTMLDivElement>(null);
	const tickerSet=useRef<HTMLDivElement>(null);
	const [quotes,setQuotes]=useState<MarketQuote[]>([]);
	const [status,setStatus]=useState<TickerStatus>('loading');
	const quotesRef=useRef<MarketQuote[]>([]);
	const [loopLayout,setLoopLayout]=useState({copies:1,duration:38});

	useEffect(()=>{
		let active=true;
		let refreshing=false;
		const controller=new AbortController();
		async function refresh(){
			if(refreshing||document.visibilityState==='hidden')return;
			refreshing=true;
			try{
				const response=await fetchWithTimeout(`/api/live-markets?symbols=${encodeURIComponent(symbols)}`,{cache:'no-store',signal:controller.signal},6_000);
				if(!response.ok)throw new Error(`Market updates request failed (${response.status}).`);
				const payload=await response.json() as MarketResult;
				const next=(payload.quotes??[]).filter(isQuote);
				if(active){
					quotesRef.current=next;
					setQuotes(current=>sameQuotes(current,next)?current:next);
					setStatus(!next.length?'unavailable'
						:next.some(quote=>quoteIsStale(quote,Date.now()))?'stale'
							:payload.marketDataStatus==='PARTIAL'?'partial':'ready');
				}
			}catch{
				if(active)setStatus(quotesRef.current.length?'connection-error':'unavailable');
			}finally{
				refreshing=false;
			}
		}
		void refresh();
		const timer=window.setInterval(()=>void refresh(),MARKET_UI_REFRESH_INTERVAL_MS);
		const onReconnect=()=>void refresh();
		const onOffline=()=>setStatus(quotesRef.current.length?'connection-error':'unavailable');
		document.addEventListener('visibilitychange',onReconnect);
		window.addEventListener('online',onReconnect);
		window.addEventListener('offline',onOffline);
		return()=>{
			active=false;
			controller.abort();
			window.clearInterval(timer);
			document.removeEventListener('visibilitychange',onReconnect);
			window.removeEventListener('online',onReconnect);
			window.removeEventListener('offline',onOffline);
		};
	},[]);

	useEffect(()=>{
		const viewport=tickerWindow.current;
		const set=tickerSet.current;
		const group=set?.querySelector<HTMLElement>('.global-market-ticker-group');
		if(!viewport||!set||!group||!quotes.length)return;
		const updateLayout=()=>{
			const groupWidth=group.getBoundingClientRect().width;
			const viewportWidth=viewport.clientWidth;
			if(!groupWidth||!viewportWidth)return;
			const copies=Math.max(1,Math.ceil(viewportWidth/groupWidth));
			const duration=Math.max(28,Math.round((groupWidth*copies)/60));
			setLoopLayout(current=>current.copies===copies&&current.duration===duration?current:{copies,duration});
		};
		updateLayout();
		const observer=new ResizeObserver(updateLayout);
		observer.observe(viewport);
		observer.observe(group);
		return()=>observer.disconnect();
	},[quotes]);

	const items=quotes.map(quote=>{
		const change=Number.isFinite(quote.changePercent)?quote.changePercent:0;
		const stale=quote.isStale===true||status==='stale'||status==='connection-error';
		return (
			<span className={`global-market-update${stale?' is-stale':''}`} key={quote.asset.id} title={`${quote.source}${stale?' · stale quote':''}`}>
				<strong>{quote.asset.id}</strong>
				<span>{quote.price.toLocaleString(undefined,{minimumFractionDigits:2,maximumFractionDigits:quote.asset.currency==='JPY'?0:4})}</span>
				<i className={quote.changeKnown===false?'':change>=0?'is-positive':'is-negative'}>{quote.changeKnown===false?'—':`${change>=0?'+':''}${change.toFixed(2)}%`}</i>
				{stale&&<small>STALE</small>}
			</span>
		);
	});
	const statusLabel:Record<TickerStatus,string>={
		loading:'Loading',
		ready:'Live data',
		partial:'Partial data',
		stale:'Stale data',
		'connection-error':'Connection issue',
		unavailable:'Unavailable',
	};
	const tickerSetContent=Array.from({length:loopLayout.copies},(_,copy)=>
		<div className="global-market-ticker-group" key={copy} aria-hidden={copy>0||undefined}>{items}</div>,
	);

	return (
		<aside className="global-market-ticker" aria-label="Market updates" data-market-status={status}>
			<div className="global-market-ticker-label"><i aria-hidden="true"/><span>MARKET UPDATES</span></div>
			<div className="global-market-ticker-window" ref={tickerWindow} tabIndex={0} aria-label="Scrollable market quotes">
				{items.length>0?
					<div className={`global-market-ticker-track${status==='connection-error'?' is-connection-error':''}`} style={{'--ticker-duration':`${loopLayout.duration}s`} as CSSProperties}>
						<div className="global-market-ticker-set" ref={tickerSet}>{tickerSetContent}</div>
						<div className="global-market-ticker-set" aria-hidden="true">{tickerSetContent}</div>
					</div>
					:<span className="global-market-ticker-state" role="status">{status==='loading'?'Loading market updates…':'Market updates unavailable'}</span>}
				{items.length>0&&status!=='ready'&&<span className={`global-market-ticker-state is-${status}`} role="status">{statusLabel[status]}</span>}
			</div>
		</aside>
	);
}
