'use client';

import {useEffect,useRef,useState} from 'react';
import LivePriceChart from '@/components/LivePriceChart';
import {fetchWithTimeout} from '@/lib/client-fetch';
import {useHomeMarketData} from '@/components/HomeMarketData';
import {useLocale} from '@/lib/i18n-context';
import {isExternalMarketDataSource,type MarketCandle,type MarketQuote,type TimeframeId} from '@/lib/live-market';

export default function HomeMarketPreview(){
	const {translate}=useLocale();
	const {markets,status,marketDataStatus,updatedAt}=useHomeMarketData();
	const [selected,setSelected]=useState('BTC');
	const [flash,setFlash]=useState<'up'|'down'|''>('');
	const [now,setNow]=useState(0);
	const [timeframe,setTimeframe]=useState<TimeframeId>('1m');
	const [history,setHistory]=useState<{symbol:string;candles:MarketCandle[];interval:string;quote:MarketQuote|null;source:string;isStale?:boolean}|null>(null);
	const [historyLoading,setHistoryLoading]=useState(false);
	const [historyError,setHistoryError]=useState('');
	const [historyRetry,setHistoryRetry]=useState(0);
	const prevPrice=useRef<number|null>(null);
	const current=markets.find(item=>item.id===selected);
	const currentId=selected||'BTC';
	const currentPrice=current?.price;
	const currentQuoteSource=current?.quote.source;
	const visibleMarkets=markets.slice(0,4);

	useEffect(()=>{
		if(currentPrice===undefined)return;
		const previous=prevPrice.current;
		prevPrice.current=currentPrice;
		if(previous===null||previous===currentPrice)return;
		setFlash(currentPrice>previous?'up':'down');
		const timer=window.setTimeout(()=>setFlash(''),700);
		return()=>window.clearTimeout(timer);
	},[currentPrice,currentId]);

	useEffect(()=>{
		if(markets.length)setSelected(value=>markets.some(item=>item.id===value)?value:markets.find(item=>item.id==='BTC')?.id||markets[0].id);
	},[markets]);

	useEffect(()=>{
		if(updatedAt===null)return;
		setNow(Date.now());
		const timer=window.setInterval(()=>setNow(Date.now()),1_000);
		return()=>window.clearInterval(timer);
	},[updatedAt]);

	useEffect(()=>{
		if(!currentId){
			setHistory(null);setHistoryError('');setHistoryLoading(false);
			return;
		}
		let active=true;
		const controller=new AbortController();
		setHistory(null);setHistoryError('');setHistoryLoading(true);
		void fetchWithTimeout(`/api/live-markets/${encodeURIComponent(currentId)}?timeframe=${timeframe}`,{cache:'no-store',signal:controller.signal},8_000)
			.then(async response=>{
				const result=await response.json() as {candles?:MarketCandle[];interval?:string;quote?:MarketQuote|null;source?:string;isStale?:boolean;error?:string};
				if(!response.ok)throw new Error(result.error||'Provider chart history is unavailable.');
				if(!result.source||!isExternalMarketDataSource(result.source))throw new Error('External market history is unavailable.');
				if(!Array.isArray(result.candles)||!result.candles.length)throw new Error('No provider candles are available for this range.');
				if(active)setHistory({symbol:currentId,candles:result.candles,interval:result.interval||'1m',quote:result.quote||null,source:result.source,isStale:result.isStale});
			})
			.catch(error=>{if(active&&!controller.signal.aborted)setHistoryError(error instanceof Error?error.message:'Provider chart history is unavailable.')})
			.finally(()=>{if(active)setHistoryLoading(false)});
		return()=>{active=false;controller.abort()};
	},[currentId,timeframe,historyRetry,marketDataStatus]);

	const currentHistory=history?.symbol===currentId?history:null;
	const changePct=current?.change;
	const changeClass=changePct===undefined?'':changePct>=0?'is-up':'is-down';
	const ageLabel=updatedAt!==null?`${Math.max(0,Math.round((now-updatedAt)/1000))}s`:'—';
	const sourceStatus=marketDataStatus==='AVAILABLE'?'EXTERNAL':marketDataStatus==='PARTIAL'?'PARTIAL':marketDataStatus==='STALE'?'STALE':'UNAVAILABLE';

	return <div className="market-stage is-live" aria-label={translate('marketView')}>
		<div className="market-stage-top">
			<div className="market-source"><span className="source-dot"/>Market prices</div>
			<span className="market-time"><span className={`live-pill ${marketDataStatus==='AVAILABLE'?'is-live':'is-reference'}`}>{sourceStatus}</span> {translate('marketView')} · {ageLabel}</span>
		</div>
		<div className="market-stage-instrument">
			<div>
				<p className="eyebrow">{translate('selectedInstrument')}</p>
				<h2>{current?.symbol||currentId||translate('marketOverview')}</h2>
				{current?.name&&<p className="market-instrument-name">{current.name}</p>}
			</div>
			<div className={`market-stage-price ${flash?`flash-${flash}`:''}`} aria-live="polite">
				{current?current.price.toLocaleString(undefined,{minimumFractionDigits:2,maximumFractionDigits:current.price<10?4:2}):status==='error'?translate('unavailable'):translate('loading')}
				<small>{current?.quote.isStale?'Stale external quote':'External market quote'} · USD{changePct!==undefined&&<em className={changeClass}>{changePct>=0?'+':''}{(changePct*100).toFixed(2)}%</em>}</small>
			</div>
		</div>
		<div className="market-stage-chart">
			{currentHistory
				?<LivePriceChart candles={currentHistory.candles} quote={currentQuoteSource&&isExternalMarketDataSource(currentQuoteSource)?current.quote:undefined} timeframe={timeframe} onTimeframeChange={setTimeframe} interval={currentHistory.interval} source={currentHistory.source} historyStale={currentHistory.isStale} loading={historyLoading} error={historyError}/>
					:<div className="market-chart-empty" role={historyError?'alert':'status'}>{historyError||'Loading provider market history…'}{historyError&&<button type="button" className="button-secondary mt-3" onClick={()=>setHistoryRetry(value=>value+1)} disabled={historyLoading}>Retry history</button>}</div>}
			<div className="chart-axis-labels"><span>{currentHistory?'PROVIDER MARKET DATA':'MARKET HISTORY'}</span><span>{translate('marketFeedLabel')}</span></div>
		</div>
		<div className="market-stage-footer">
			<div className="market-pair-list" aria-label={translate('marketView')}>
				{visibleMarkets.map(item=><button key={item.id} type="button" className={item.id===selected?'is-selected':''} aria-pressed={item.id===selected} onClick={()=>setSelected(item.id)}>
					<span>{item.symbol}</span><b>{item.price.toLocaleString(undefined,{maximumFractionDigits:4})}</b>
					{item.change!==undefined&&<i className={item.change>=0?'ticker-positive':'ticker-negative'}>{item.change>=0?'+':''}{(item.change*100).toFixed(2)}%</i>}
				</button>)}
				{!visibleMarkets.length&&<span className="muted">{'No instruments available'}</span>}
			</div>
			<span className="market-feed-status"><span className={`source-dot ${marketDataStatus==='AVAILABLE'?'is-live':''}`}/>{status==='ready'?marketDataStatus==='AVAILABLE'?'External market prices':marketDataStatus==='PARTIAL'?'Some prices are unavailable':marketDataStatus==='STALE'?'Stale external prices':'External prices unavailable':translate('feedStatus',{status:status.toUpperCase()})}</span>
		</div>
	</div>;
}
