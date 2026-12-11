'use client';

import {useEffect,useState} from 'react';
import {RefreshCw} from 'lucide-react';

type ServiceStatus='AVAILABLE'|'UNAVAILABLE'|'DISABLED';
type ProviderStatus={
	checkedAt:string;
	internalSimulation:{simulationEngine:ServiceStatus;accountLedger:ServiceStatus;adminAuthorization:ServiceStatus;simulatedTradeExecution:ServiceStatus;simulatedDepositsAndWithdrawals:ServiceStatus;simulatedInvestmentSettlement:ServiceStatus};
	marketData:{
		status:string;provider:string;apiAuthenticationStatus:string;lastSuccessfulRequestAt:string|null;lastDataAt:string|null;freshness:string;failoverCount:number;
		rateLimitErrors:number;providerErrors:number;errorCode:string|null;capabilities:string[];usedForOrderExecution:false;
		historicalData:{status:string;symbol:string;timeframe:string;provider:string|null};
		anomalies?:Array<{kind:string;symbol:string;timeframe?:string;preferredSource:string;selectedSource:string;differencePercent:number;occurredAt:string}>;
		providers:Array<{
			id:string;name:string;status:string;dataStatus:string;configured:boolean;categories:string[];capabilities:string[];
			feed?:string;responseTimeMs?:number|null;lastSuccessfulRequestAt?:string|null;lastDataAt?:string|null;rateLimitErrors?:number;errorCode?:string;
			websocketHealth?:{status:string;feed:string;stockStatus:string;cryptoStatus:string;latestQuoteTimestamp:string|null;lastConnectedAt:string|null;lastMessageAt:string|null;lastFailureReason:string|null;reconnectCount:number};
		}>;
	};
	identity:{status:string;adminReviewAvailable:ServiceStatus;externalVerification:'DISABLED'};
};
type ProviderDiagnosis={summary:string;issues:Array<{providerId:string;category:string;diagnosis:string;recommendation:string}>};

const statusClass=(status:string)=>['AVAILABLE','CONFIGURED','HEALTHY','CONNECTED','AUTHENTICATED','LIVE','FRESH','SUBSCRIBED'].includes(status)?'text-profit':
	['DELAYED','CONNECTING','UNKNOWN'].includes(status)?'text-amber-300':
	['DISABLED','NOT_CONFIGURED','NOT_CHECKED'].includes(status)?'muted':'text-loss';

export default function AdminProvidersPanel(){
	const [data,setData]=useState<ProviderStatus|null>(null);
	const [error,setError]=useState('');
	const [loading,setLoading]=useState(true);
	const [diagnosis,setDiagnosis]=useState<ProviderDiagnosis|null>(null);
	const [diagnosisError,setDiagnosisError]=useState('');
	const [diagnosing,setDiagnosing]=useState(false);
	async function load(){
		setLoading(true);
		try{
			const response=await fetch('/api/admin/providers/status',{cache:'no-store'});
			const result=await response.json();
			if(!response.ok)throw new Error(result.error||'Internal service health is unavailable.');
			setData(result);setError('');
		}catch(exception){setError(exception instanceof Error?exception.message:'Internal service health is unavailable.')}
		finally{setLoading(false)}
	}
	async function diagnose(){
		setDiagnosing(true);setDiagnosisError('');
		try{
			const response=await fetch('/api/admin/providers/status',{method:'POST',cache:'no-store'});
			const result=await response.json();
			if(!response.ok)throw new Error(result.error||'Provider diagnosis is unavailable.');
			setDiagnosis(result.diagnosis as ProviderDiagnosis);
		}catch(exception){
			setDiagnosisError(exception instanceof Error?exception.message:'Provider diagnosis is unavailable.');
		}finally{setDiagnosing(false)}
	}
	useEffect(()=>{void load()},[]);
	const services=data?.internalSimulation;
	return <section id="providers" className="card p-4 sm:p-5">
		<header className="flex flex-wrap items-start justify-between gap-3">
			<div><h2 className="font-bold">Internal service health</h2><p className="mt-1 text-sm muted">Status reflects database and service checks, not user transactions.</p></div>
			<div className="flex flex-wrap gap-2"><button className="btn min-h-11 bg-white/5" type="button" onClick={()=>void diagnose()} disabled={diagnosing}><RefreshCw size={15}/>{diagnosing?'Diagnosing…':'AI diagnosis'}</button><button className="btn min-h-11 bg-white/5" type="button" onClick={()=>void load()} disabled={loading}><RefreshCw size={15}/>Refresh</button></div>
		</header>
		{error?<p className="mt-3 text-sm text-loss" role="alert">{error}</p>:loading&&!data?<p className="mt-3 muted" role="status">Checking internal services…</p>:data&&<div className="mt-4 grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
			<article className="rounded-lg border border-white/10 p-3"><h3 className="font-semibold">Internal financial operations</h3>
				{([
					['S2 · DEMO price service',services!.simulationEngine],['Account ledger',services!.accountLedger],['Admin authorization',services!.adminAuthorization],['Internal S2 trade execution',services!.simulatedTradeExecution],['Internal deposits and withdrawals',services!.simulatedDepositsAndWithdrawals],['Investment settlement',services!.simulatedInvestmentSettlement],
				] as [string,ServiceStatus][]).map(([label,status])=><p className="mt-2 flex justify-between gap-3 text-sm" key={label}><span>{label}</span><b className={statusClass(status)}>{status}</b></p>)}
			</article>
			<article className="rounded-lg border border-white/10 p-3"><h3 className="font-semibold">Market data</h3>
				<p className="mt-2 text-sm">Primary provider: <b>{data.marketData.provider}</b></p>
				<p className="text-sm">Connection: <b className={statusClass(data.marketData.status)}>{data.marketData.status}</b></p>
				<p className="text-sm">API authentication: <b className={statusClass(data.marketData.apiAuthenticationStatus)}>{data.marketData.apiAuthenticationStatus}</b></p>
				{data.marketData.providers.map(provider=><div className="mt-2 border-t border-white/10 pt-2 text-sm" key={provider.id}>
					<p><b>{provider.name}</b> · REST <b className={statusClass(provider.status)}>{provider.status}</b> · Data <b className={statusClass(provider.dataStatus)}>{provider.dataStatus}</b> · {provider.responseTimeMs===null||provider.responseTimeMs===undefined?'No latency sample':`${provider.responseTimeMs} ms`}</p>
					<p className="text-xs muted">Assets: {provider.categories.join(', ')} · Auth: {provider.configured?(provider.status==='CONNECTED'||provider.status==='STALE_DATA'?'authenticated':'configured; not verified'):'not configured'} · Latest quote: {provider.lastDataAt?new Date(provider.lastDataAt).toLocaleString():'none'} · Last success: {provider.lastSuccessfulRequestAt?new Date(provider.lastSuccessfulRequestAt).toLocaleString():'none'} · Rate limits: {provider.rateLimitErrors??0}{provider.errorCode?` · Last failure: ${provider.errorCode}`:''}</p>
					{provider.id==='alpaca'&&<p className="text-xs text-amber-300">Stock feed: {provider.feed??provider.websocketHealth?.feed.toUpperCase()??'IEX'}. IEX is exchange-specific, not consolidated US coverage; Alpaca stock execution requires an entitled SIP feed.</p>}
					{provider.websocketHealth&&<p className="text-xs muted">WebSocket: <b className={statusClass(provider.websocketHealth.status)}>{provider.websocketHealth.status}</b> ({provider.websocketHealth.feed.toUpperCase()} feed) · Stocks {provider.websocketHealth.stockStatus} · Crypto {provider.websocketHealth.cryptoStatus} · Latest stream quote: {provider.websocketHealth.latestQuoteTimestamp?new Date(provider.websocketHealth.latestQuoteTimestamp).toLocaleString():'none'} · Reconnects {provider.websocketHealth.reconnectCount}{provider.websocketHealth.lastFailureReason?` · ${provider.websocketHealth.lastFailureReason}`:''}</p>}
				</div>)}
				<p className="mt-2 text-sm">Last successful request: {data.marketData.lastSuccessfulRequestAt?new Date(data.marketData.lastSuccessfulRequestAt).toLocaleString():'None'}</p>
				<p className="text-sm">Latest data timestamp: {data.marketData.lastDataAt?new Date(data.marketData.lastDataAt).toLocaleString():'None'}</p>
				<p className="text-sm">Data freshness: <b className={statusClass(data.marketData.freshness)}>{data.marketData.freshness}</b> · Automatic failovers: {data.marketData.failoverCount}</p>
				<p className="text-sm">Rate-limit errors: <b>{data.marketData.rateLimitErrors}</b> · Provider errors: <b>{data.marketData.providerErrors}</b></p>
				{data.marketData.errorCode&&<p className="mt-2 text-xs text-loss">Provider diagnostic: {data.marketData.errorCode}</p>}
				<p className="mt-2 text-sm">Chart candles (AAPL, 1d): <b className={statusClass(data.marketData.historicalData.status)}>{data.marketData.historicalData.status}</b></p>
				<p className="text-sm">Chart history provider: {data.marketData.historicalData.provider??'None'}</p>
				{data.marketData.anomalies?.slice(-5).map((anomaly,index)=><p className="mt-2 text-xs text-loss" key={`${anomaly.kind}-${anomaly.occurredAt}-${index}`}>{anomaly.kind}: {anomaly.symbol}{anomaly.timeframe?` ${anomaly.timeframe}`:''} · {anomaly.preferredSource} vs {anomaly.selectedSource} · {anomaly.differencePercent.toFixed(2)}% · {new Date(anomaly.occurredAt).toLocaleString()}</p>)}
				<p className="mt-2 text-sm">Capabilities: {data.marketData.capabilities.length?data.marketData.capabilities.join(', '):'None verified'}</p>
				<p className="mt-2 text-xs muted">Provider data is read-only and never used to move funds or price order execution. Availability depends on each configured provider’s plan and symbol access.</p>
			</article>
			<article className="rounded-lg border border-white/10 p-3"><h3 className="font-semibold">Identity review</h3><p className="mt-2 text-sm">Admin review: <b className={statusClass(data.identity.adminReviewAvailable)}>{data.identity.adminReviewAvailable}</b></p><p className="text-sm">External verification: <b className={statusClass(data.identity.externalVerification)}>{data.identity.externalVerification}</b></p><p className="mt-2 text-xs muted">Tier 3 reflects internal administrator review only.</p></article>
		</div>}
		{diagnosisError&&<p className="mt-3 text-sm text-loss" role="alert">{diagnosisError}</p>}
		{diagnosis&&<article className="mt-4 rounded-lg border border-amber-400/20 bg-amber-400/5 p-3" aria-label="AI provider advisory">
			<h3 className="font-semibold">AI provider advisory · advisory only</h3>
			<p className="mt-2 text-sm">{diagnosis.summary}</p>
			{diagnosis.issues.map((issue,index)=><div className="mt-3 border-t border-white/10 pt-2 text-sm" key={`${issue.providerId}-${index}`}>
				<b>{issue.providerId} · {issue.category}</b><p>{issue.diagnosis}</p><p className="muted">Suggestion: {issue.recommendation}</p>
			</div>)}
		</article>}
		{data&&<p className="mt-3 text-xs muted">Checked {new Date(data.checkedAt).toLocaleString()}</p>}
	</section>;
}