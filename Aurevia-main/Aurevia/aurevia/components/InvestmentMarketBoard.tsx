'use client';

import {useEffect,useState} from 'react';
import {Activity,RefreshCw} from 'lucide-react';
import LivePriceChart from '@/components/LivePriceChart';
import {fetchWithTimeout} from '@/lib/client-fetch';
import {isExternalMarketDataSource,type MarketCandle,type MarketQuote,type TimeframeId} from '@/lib/live-market';

type MarketHistory={quote:MarketQuote|null;candles:MarketCandle[];timeframe:TimeframeId;interval?:string;source:string;isStale?:boolean};

export default function InvestmentMarketBoard({symbol}:{symbol:string|null}){
	const [history,setHistory]=useState<MarketHistory|null>(null);
	const [loading,setLoading]=useState(false);
	const [error,setError]=useState('');
	const [updatedAt,setUpdatedAt]=useState('');
	const [retryCount,setRetryCount]=useState(0);
	const [timeframe,setTimeframe]=useState<TimeframeId>('1m');

	useEffect(()=>{
		if(!symbol){setHistory(null);setError('');return}
		let active=true;
		let inFlight=false;
		const controller=new AbortController();
		const refresh=async()=>{
			if(inFlight||document.visibilityState==='hidden')return;
			inFlight=true;
			setLoading(true);
			try{
				const response=await fetchWithTimeout(`/api/live-markets/${encodeURIComponent(symbol)}?timeframe=${timeframe}`,{cache:'no-store',signal:controller.signal},8_000);
				const result=await response.json();
				if(!response.ok)throw new Error(result.error||'Market context is unavailable.');
				if(!isExternalMarketDataSource(result.source))throw new Error('External market history is unavailable.');
				if(active){setHistory(result as MarketHistory);setUpdatedAt(new Date().toISOString());setError('')}
			}catch(exception){
				if(active&&!controller.signal.aborted){
					setError(exception instanceof Error?exception.message:'Market context is unavailable.');
					setHistory(current=>current?{...current,isStale:true,staleReason:'Refresh failed; showing the previous provider history.'}:null);
				}
			}finally{inFlight=false;if(active)setLoading(false)}
		};
		setLoading(true);setError('');setHistory(null);
		void refresh();
		const timer=window.setInterval(()=>void refresh(),30_000);
		return()=>{active=false;controller.abort();window.clearInterval(timer)};
	},[retryCount,symbol,timeframe]);

	if(!symbol)return null;
	return <section className="account-panel card p-5 investment-market-board" aria-label="Investment market context">
		<div className="account-panel-title">
			<div><span className="account-kicker"><Activity size={13}/> Market context</span><h2>{symbol} · Candlestick view</h2><p className="account-panel-subtitle">{history?.source||'External market data'} · {history?.isStale?'STALE · ':''}Market reference only. This chart does not represent an investment position or credited earnings.</p></div>
			{history?.quote&&<div className="investment-market-quote"><b>{history.quote.price.toLocaleString(undefined,{minimumFractionDigits:2,maximumFractionDigits:6})} {history.quote.asset.currency}</b><span>{history.quote.marketStatus||'Market status unavailable'}{history.quote.isStale?' · Delayed':''}</span></div>}
		</div>
		{history?<LivePriceChart candles={history.candles} quote={history.quote||undefined} timeframe={timeframe} onTimeframeChange={setTimeframe} interval={history.interval} source={history.source} historyStale={history.isStale} loading={loading} error={error}/>:<div className="investment-market-placeholder" role="status">{error||'Loading market context…'}</div>}
		<div className="investment-market-footer"><span>{error&&!history?'Chart temporarily unavailable':history?.quote?.isStale?'Last available market reference may be delayed':'Quotes may be delayed and are not an execution price.'}</span><span>{updatedAt?`Updated ${new Date(updatedAt).toLocaleTimeString()}`:loading?'Connecting…':''}</span><button type="button" className="text-link" onClick={()=>setRetryCount(value=>value+1)} disabled={loading}><RefreshCw size={13}/> Refresh</button></div>
	</section>;
}
