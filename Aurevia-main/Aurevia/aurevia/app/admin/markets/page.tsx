'use client';

import {useCallback,useEffect,useState} from 'react';
import {Activity,RefreshCw,Sparkles} from 'lucide-react';
import AdminNav from '@/components/AdminNav';

type Instrument={id:string;symbol:string;name:string;enabled:boolean;updatedAt:string};
type MarketActivity={id:string;action:string;entityId:string|null;symbol:string|null;direction:'UP'|'DOWN'|null;previousPrice:string|null;newPrice:string|null;volatilityPercent:string|null;dataMode:'SIMULATED'|null;createdAt:string};
type MarketReviewData={generatedAt:string;instruments:Instrument[];activities:MarketActivity[]};
type AiReview={summary:string;highlights:Array<{activityId:string;observation:string}>};

export default function AdminMarkets(){
	const [marketData,setMarketData]=useState<MarketReviewData|null>(null);
	const [reviewBusy,setReviewBusy]=useState(false);
	const [error,setError]=useState('');
	const [reviewError,setReviewError]=useState('');
	const [review,setReview]=useState<{review:AiReview;model:string;generatedAt:string}|null>(null);
	const load=useCallback(async()=>{
		try{
			const response=await fetch('/api/admin/market/review',{cache:'no-store'});
			const result=await response.json();
			if(!response.ok)throw new Error(result.error||'Unable to load market activity.');
			setMarketData(result);
			setError('');
		}catch(exception){setError(exception instanceof Error?exception.message:'Unable to load market activity.')}
	},[]);
	useEffect(()=>{void load()},[load]);

	async function runReview(){
		if(reviewBusy)return;
		setReviewBusy(true);setReviewError('');
		try{
			const response=await fetch('/api/admin/market/review',{method:'POST',cache:'no-store'});
			const result=await response.json();
			if(!response.ok)throw new Error(result.error||'Unable to generate AI market review.');
			setReview(result);
		}catch(exception){setReviewError(exception instanceof Error?exception.message:'Unable to generate AI market review.')}
		finally{setReviewBusy(false)}
	}

	return <><AdminNav/><main className="account-page">
		<header className="account-heading"><div><span className="account-kicker">ADMINISTRATION · MARKET OPERATIONS</span><h1>Market management</h1><p>Review market configuration and audit history. Market prices are sourced from external providers; synthetic price updates are disabled.</p></div><button type="button" className="icon-action" aria-label="Refresh market instruments" onClick={()=>void load()}><RefreshCw size={15}/></button></header>
		{error&&<p className="mb-3 text-sm text-loss" role="alert">{error}</p>}
		<section className="account-panel card mt-4 p-5">
			<div className="account-panel-title"><div><h2><Sparkles size={16} className="gold"/> Market Review</h2><p className="account-panel-subtitle">AI reviews the current stored instrument snapshot and actual market-operation audit events. Generated review is informational and not a forecast.</p></div><button type="button" className="btn min-h-10 bg-white/5" disabled={reviewBusy||!marketData} onClick={()=>void runReview()}><Sparkles size={14}/>{reviewBusy?'Reviewing…':'Generate AI review'}</button></div>
			{reviewError&&<p className="mt-3 text-sm text-loss" role="alert">{reviewError}</p>}
			{review&&<div className="market-ai-review" aria-live="polite"><p>{review.review.summary}</p>{review.review.highlights.length>0&&<ul>{review.review.highlights.map(highlight=><li key={highlight.activityId}>{highlight.observation}</li>)}</ul>}<small>AI configuration: {review.model} · generated {new Date(review.generatedAt).toLocaleString()}</small></div>}
			{marketData&&<div className="market-review-source"><Activity size={14}/><span>AI input is limited to the current instrument snapshot and {marketData.activities.length} actual audit events from the last 24 hours. DEMO records are labeled; no live quote is implied.</span></div>}
		</section>
		<section className="account-panel card mt-4 p-5"><div className="account-panel-title"><div><h2>Supported instruments</h2><p className="account-panel-subtitle">Instrument catalog only; stored internal reference prices are not displayed as market data.</p></div><button type="button" className="icon-action" aria-label="Refresh market activity" onClick={()=>void load()}><RefreshCw size={15}/></button></div>
		{marketData?.instruments.length?<div className="account-table-wrap"><table className="account-table"><thead><tr><th>Symbol</th><th>Instrument</th><th>Status</th><th>Last changed</th></tr></thead><tbody>{marketData.instruments.map(item=><tr key={item.id}><td>{item.symbol}</td><td>{item.name}</td><td>{item.enabled?'Enabled':'Disabled'}</td><td>{new Date(item.updatedAt).toLocaleString()}</td></tr>)}</tbody></table></div>:<p className="account-empty">{marketData?'No supported instruments are configured.':'Loading supported instruments…'}</p>}
		</section>
		<section className="account-panel card mt-4 p-5"><div className="account-panel-title"><div><h2>Recent market activity</h2><p className="account-panel-subtitle">Stored instrument and DEMO audit events from the last 24 hours. This is not a live-provider execution feed.</p></div><span className="status-pill">{marketData?.activities?.length ?? 0} EVENTS</span></div>
			{marketData?.activities.length?<div className="account-table-wrap"><table className="account-table"><thead><tr><th>Time</th><th>Activity</th><th>Instrument</th><th>Price change</th><th>Source</th></tr></thead><tbody>{marketData.activities.map(activity=><tr key={activity.id}><td>{new Date(activity.createdAt).toLocaleString()}</td><td>{activity.action==='SIMULATED_MARKET_TICK'?'S2 · DEMO PRICE UPDATE':activity.action.replaceAll('_',' ')}</td><td>{activity.symbol||activity.entityId||'—'}</td><td>{activity.previousPrice&&activity.newPrice?`${activity.previousPrice} → ${activity.newPrice}`:'—'}</td><td>{activity.dataMode==='SIMULATED'?'S2 · DEMO':activity.dataMode||'Internal audit'}</td></tr>)}</tbody></table></div>:<p className="account-empty">{marketData?'No market audit events were recorded in the last 24 hours.':'Loading market activity…'}</p>}
		</section>
	</main></>;
}
