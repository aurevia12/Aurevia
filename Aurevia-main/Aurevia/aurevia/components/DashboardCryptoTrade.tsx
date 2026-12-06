'use client';

import {FormEvent,useCallback,useEffect,useMemo,useRef,useState} from 'react';
import {ArrowDownRight,ArrowUpRight,LoaderCircle,RefreshCw,TrendingUp} from 'lucide-react';
import {formatUsd} from '@/lib/currency-format';
import {isExternalMarketDataSource,MARKET_UI_REFRESH_INTERVAL_MS,type MarketQuote} from '@/lib/live-market';
import {fetchWithTimeout} from '@/lib/client-fetch';

type CryptoInstrument={id:string;symbol:string;name:string;baseAsset:string;quoteAsset:string;price:number|string;takerFee:number|string;updatedAt:string;lastUpdatedAt?:string;liveQuote:MarketQuote};
type CryptoPosition={side:string;quantity:number|string;instrument:{id:string}};
const cryptoBases=new Set(['AUR','BTC','ETH']);
const priceFormat=new Intl.NumberFormat('en-US',{style:'currency',currency:'USD',maximumFractionDigits:8});

export default function DashboardCryptoTrade({accountMode,cash,onTradeComplete}:{accountMode:'DEMO'|'REAL';cash:string|null;onTradeComplete:()=>void|Promise<void>}){
 const [instruments,setInstruments]=useState<CryptoInstrument[]>([]);
 const [positions,setPositions]=useState<CryptoPosition[]>([]);
 const [selectedId,setSelectedId]=useState('');
 const [side,setSide]=useState<'BUY'|'SELL'>('BUY');
 const [quantity,setQuantity]=useState('0.01');
 const [loading,setLoading]=useState(true);
 const [submitting,setSubmitting]=useState(false);
 const [error,setError]=useState('');
 const [notice,setNotice]=useState('');
 const loadController=useRef<AbortController|null>(null);

 const load=useCallback(async()=>{
  loadController.current?.abort();
  const controller=new AbortController();
  loadController.current=controller;
  try{
   const [marketResponse,positionResponse,quoteResponse]=await Promise.all([
    fetchWithTimeout('/api/market',{cache:'no-store',signal:controller.signal},8_000),
    fetchWithTimeout('/api/positions',{cache:'no-store',signal:controller.signal},8_000),
    fetchWithTimeout('/api/live-markets?symbols=BTC,ETH',{cache:'no-store',signal:controller.signal},6_000),
   ]);
   const [marketResult,positionResult,quoteResult]=await Promise.all([marketResponse.json(),positionResponse.json(),quoteResponse.json()]);
   if(!marketResponse.ok)throw new Error(marketResult.error||'DEMO crypto prices are unavailable.');
   if(!positionResponse.ok)throw new Error(positionResult.error||`${accountMode} positions are unavailable.`);
   const externalQuotes=(quoteResult.quotes as MarketQuote[]|undefined)?.filter(quote=>{
    const age=Date.now()-Date.parse(quote.updatedAt);
    return isExternalMarketDataSource(quote.source)&&!quote.isStale&&age>=-5_000&&age<=30_000&&Number.isFinite(quote.price)&&quote.price>0;
   })??[];
   const nextInstruments=(marketResult as Omit<CryptoInstrument,'liveQuote'>[]).flatMap(item=>{
    if(!cryptoBases.has(item.baseAsset)||item.quoteAsset!=='USD')return [];
    const liveQuote=externalQuotes.find(quote=>quote.asset.id===item.baseAsset);
    return liveQuote?[{...item,price:liveQuote.price,updatedAt:liveQuote.updatedAt,lastUpdatedAt:liveQuote.updatedAt,liveQuote}]:[];
   });
   setInstruments(nextInstruments);
   setSelectedId(current=>nextInstruments.some(item=>item.id===current)?current:nextInstruments[0]?.id||'');
   setPositions(positionResult as CryptoPosition[]);
   setError('');
  }  catch(exception){if(!controller.signal.aborted)setError(exception instanceof Error?exception.message:'Unable to load DEMO crypto trading.');}
  finally{if(loadController.current===controller){loadController.current=null;setLoading(false)}}
 },[accountMode]);

 useEffect(()=>{
  void load();
  const timer=window.setInterval(()=>void load(),MARKET_UI_REFRESH_INTERVAL_MS);
  return()=>{loadController.current?.abort();loadController.current=null;window.clearInterval(timer)};
 },[load]);

 const selected=instruments.find(item=>item.id===selectedId);
 const selectedPrice=selected
  ?side==='BUY'?(selected.liveQuote.ask??selected.liveQuote.price):(selected.liveQuote.bid??selected.liveQuote.price)
  :0;
 const amount=Number(quantity);
 const notional=selected&&Number.isFinite(amount)?selectedPrice*amount:0;
 const fee=notional*Number(selected?.takerFee||0);
 const availableCash=Number(cash||0);
 const heldQuantity=useMemo(()=>positions.filter(position=>position.instrument.id===selectedId&&position.side==='BUY').reduce((total,position)=>total+Number(position.quantity),0),[positions,selectedId]);
 const invalidQuantity=!Number.isFinite(amount)||amount<=0;
 const exceedsCash=side==='BUY'&&notional+fee>availableCash;
 const exceedsPosition=side==='SELL'&&amount>heldQuantity;

 async function submit(event:FormEvent<HTMLFormElement>){
  event.preventDefault();
  if(!selected||submitting||invalidQuantity||exceedsCash||exceedsPosition)return;
  setSubmitting(true);setError('');setNotice('');
  try{
   const age=Date.now()-Date.parse(selected.liveQuote.updatedAt);
   if(selected.liveQuote.isStale||age < -5_000||age>30_000)throw new Error('A fresh external market quote is required before submitting this simulated order.');
   const response=await fetchWithTimeout('/api/orders',{method:'POST',headers:{'content-type':'application/json','Idempotency-Key':window.crypto.randomUUID()},body:JSON.stringify({instrumentId:selected.id,side,type:'MARKET',quantity:amount,expectedPrice:selectedPrice,observedAt:selected.liveQuote.updatedAt})},10_000);
   const result=await response.json();
   if(!response.ok)throw new Error(result.error||'The DEMO order was rejected.');
   setNotice(`${side==='BUY'?'Bought':'Sold'} ${amount} ${selected.baseAsset} in ${accountMode}. ${String(result.status||'').replaceAll('_',' ')}.`);
   await load();
   await onTradeComplete();
  }catch(exception){setError(exception instanceof Error?exception.message:'Unable to submit the DEMO order.');}
  finally{setSubmitting(false);}
 }

 return <section className="dashboard-panel card dashboard-crypto-trade" aria-labelledby="dashboard-crypto-title">
  <div className="dashboard-panel-title"><div><h2 id="dashboard-crypto-title"><TrendingUp size={15} className="gold"/>DEMO crypto trading</h2><p>Market orders use your {accountMode} virtual cash and positions.</p></div><span className={`status-pill ${accountMode==='DEMO'?'mode-demo':'mode-real'}`}>{accountMode}</span></div>
  {loading?<div className="crypto-trade-loading" role="status"><LoaderCircle size={16} className="animate-spin"/>Loading DEMO prices</div>:!instruments.length?<div className="dashboard-empty"><div><b>No DEMO crypto instruments available</b><p>Check back when crypto markets are enabled.</p></div></div>:<form className="crypto-trade-form" onSubmit={submit}>
   <div className="crypto-trade-market"><label>Crypto<select className="input" value={selectedId} onChange={event=>setSelectedId(event.target.value)}>{instruments.map(item=><option key={item.id} value={item.id}>{item.baseAsset}/USD · {item.name}</option>)}</select></label><div><span>Price</span><b>{selected?priceFormat.format(Number(selected.price)):'--'}</b></div></div>
   <div className="crypto-trade-controls"><div className="crypto-trade-side" role="group" aria-label="Trade side"><button type="button" className={side==='BUY'?'is-active':''} aria-pressed={side==='BUY'} onClick={()=>setSide('BUY')}><ArrowUpRight size={14}/>Buy</button><button type="button" className={side==='SELL'?'is-active is-sell':''} aria-pressed={side==='SELL'} onClick={()=>setSide('SELL')}><ArrowDownRight size={14}/>Sell</button></div><label>Quantity ({selected?.baseAsset||'crypto'})<input className="input" type="number" min="0.00000001" step="any" max={side==='SELL'?heldQuantity:undefined} value={quantity} onChange={event=>setQuantity(event.target.value)} inputMode="decimal" required/></label></div>
   <div className="crypto-trade-summary"><span>{accountMode} cash <b>{formatUsd(availableCash)}</b></span><span>Held <b>{heldQuantity.toLocaleString('en-US',{maximumFractionDigits:8})} {selected?.baseAsset||''}</b></span><span>Est. fee <b>{formatUsd(fee)}</b></span><span>{side==='BUY'?'Est. total':'Est. proceeds'} <b>{formatUsd(side==='BUY'?notional+fee:notional)}</b></span></div>
   {exceedsCash&&<p className="crypto-trade-error" role="status">Not enough {accountMode} cash for this order and estimated fee.</p>}
   {exceedsPosition&&<p className="crypto-trade-error" role="status">You can sell up to your held {accountMode} quantity.</p>}
   {error&&<p className="crypto-trade-error" role="alert">{error}</p>}
   {notice&&<p className="crypto-trade-notice" role="status">{notice}</p>}
   <div className="crypto-trade-footer"><small>Positions can gain or lose value as prices move.</small><button className="btn bg-gold text-black" type="submit" disabled={!selected||submitting||invalidQuantity||exceedsCash||exceedsPosition}>{submitting?'Submitting…':`${side==='BUY'?'Buy':'Sell'} ${selected?.baseAsset||'crypto'}`} {submitting?<LoaderCircle size={14} className="animate-spin"/>:null}</button><button className="crypto-trade-refresh" type="button" aria-label="Refresh crypto prices and positions" onClick={()=>void load()} disabled={submitting}><RefreshCw size={14}/></button></div>
  </form>}
 </section>;
}