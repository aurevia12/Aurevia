'use client';

import {useEffect,useMemo,useRef,useState,type CSSProperties} from 'react';
import {useHomeMarketData} from '@/components/HomeMarketData';
import {useLocale} from '@/lib/i18n-context';

export default function HomeMarketTicker(){
  const {translate}=useLocale();
  const {markets,status,marketDataStatus}=useHomeMarketData();
  const items=useMemo(()=>markets.slice(0,8),[markets]);
  const tickerWindow=useRef<HTMLDivElement>(null);
  const tickerSet=useRef<HTMLDivElement>(null);
  const [loopLayout,setLoopLayout]=useState({copies:1,duration:32});
  const [pageHidden,setPageHidden]=useState(false);

  useEffect(()=>{
    const updateVisibility=()=>setPageHidden(document.visibilityState==='hidden');
    updateVisibility();
    document.addEventListener('visibilitychange',updateVisibility);
    return()=>document.removeEventListener('visibilitychange',updateVisibility);
  },[]);

  useEffect(()=>{
    const viewport=tickerWindow.current;
    const set=tickerSet.current;
    const sequence=set?.querySelector<HTMLElement>('.ticker-items');
    if(!viewport||!set||!sequence||!items.length)return;
    const updateLayout=()=>{
      const sequenceWidth=sequence.getBoundingClientRect().width;
      const viewportWidth=viewport.clientWidth;
      if(!sequenceWidth||!viewportWidth)return;
      const copies=Math.max(1,Math.ceil(viewportWidth/sequenceWidth));
      const duration=Math.max(24,Math.round((sequenceWidth*copies)/60));
      setLoopLayout(current=>current.copies===copies&&current.duration===duration?current:{copies,duration});
    };
    updateLayout();
    const observer=new ResizeObserver(updateLayout);
    observer.observe(viewport);
    observer.observe(sequence);
    return()=>observer.disconnect();
  },[items]);

  const stale=items.some(item=>item.freshness==='stale')||status==='error';
  const marketStatus=status==='loading'?'loading'
    :status==='error'?'connection-error'
      :stale?'stale'
        :items.length===0?'unavailable'
          :marketDataStatus==='DELAYED'?'delayed'
            :marketDataStatus==='PARTIAL'?'partial':'ready';
  const dataLabel=status==='loading'?'Loading'
    :status==='error'?'Connection issue'
      :items.length===0?'Unavailable'
        :stale?'Stale external data'
          :marketStatus==='delayed'?'Delayed external data'
            :marketStatus==='partial'?'Partial data':'External market data';

  const tickerSets=Array.from({length:2},(_,setIndex)=>(
    <div className="ticker-set" key={setIndex} ref={setIndex===0?tickerSet:undefined} aria-hidden={setIndex===1||undefined}>
      {Array.from({length:loopLayout.copies},(_,copyIndex)=>(
        <div className="ticker-items" key={copyIndex} aria-hidden={copyIndex>0||undefined}>
          {items.map(item=>{
            const change=item.change;
            const isStale=item.freshness==='stale';
            const isDelayed=!isStale&&(item.freshness==='delayed'||status==='error');
            const freshness=isStale?'stale':isDelayed?'delayed':'live';
            return <div className={`ticker-item${isStale?' is-stale':isDelayed?' is-delayed':''}`} key={item.id}
                data-freshness={freshness}
                title={`${item.quote.source} · ${freshness.toUpperCase()} · Last successful update ${item.quote.updatedAt}`}
                aria-label={`${item.symbol} ${item.price.toLocaleString()} · ${freshness} · last successful update ${item.quote.updatedAt}`}>
              <span>{item.symbol}</span>
              <b>{item.price.toLocaleString(undefined,{minimumFractionDigits:2,maximumFractionDigits:item.price<10?4:2})}</b>
              <i className={change===undefined?'':change>=0?'ticker-positive':'ticker-negative'}>
                {change===undefined?'—':`${change>=0?'+':''}${(change*100).toFixed(2)}%`}
              </i>
                <time dateTime={item.quote.updatedAt}>{new Date(item.quote.updatedAt).toLocaleTimeString([],{hour:'2-digit',minute:'2-digit'})}</time>
                {(isStale||isDelayed)&&<small>{isStale?'STALE':'DELAYED'}</small>}
            </div>;
          })}
        </div>
      ))}
    </div>
  ));

  return <div className="ticker-scroll is-live" ref={tickerWindow} tabIndex={0} aria-label={translate('demoMarketWatch')} aria-live="off" data-market-status={marketStatus}>
    {items.length>0
      ?<div className={`ticker-track${pageHidden?' is-page-hidden':''}`} style={{'--home-ticker-duration':`${loopLayout.duration}s`} as CSSProperties}>{tickerSets}</div>
      :<span className="ticker-empty">{status==='loading'?translate('loadingDemoInstruments'):status==='error'?translate('demoMarketFeedUnavailable'):translate('noDemoInstrumentsConfigured')}</span>}
    <span className={`ticker-market-state is-${marketStatus}`} role="status">{dataLabel}</span>
  </div>;
}
