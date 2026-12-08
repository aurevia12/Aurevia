'use client';

import {useEffect,useState} from 'react';
import {RefreshCw} from 'lucide-react';

type ServiceStatus='AVAILABLE'|'UNAVAILABLE'|'DISABLED';
type ProviderStatus={
	checkedAt:string;
	internalSimulation:{simulationEngine:ServiceStatus;accountLedger:ServiceStatus;adminAuthorization:ServiceStatus;simulatedTradeExecution:ServiceStatus;simulatedDepositsAndWithdrawals:ServiceStatus;simulatedInvestmentSettlement:ServiceStatus};
	marketData:{
		status:string;provider:string;apiAuthenticationStatus:string;lastSuccessfulRequestAt:string|null;lastDataAt:string|null;freshness:string;
		rateLimitErrors:number;providerErrors:number;errorCode:string|null;capabilities:string[];usedForOrderExecution:false;
		historicalData:{status:string;symbol:string;timeframe:string;provider:string|null};
		stream:{status:string;activeSubscriptions:number;reconnectAttempts:number;lastMessageAt:string|null;lastPriceAt:string|null;latencyMs:number|null;freshness:string};
		failoverStatus:string;
		assetClassCoverage:Record<string,Array<{provider:string;status:string;symbol:string}>>;
		anomalies?:Array<{kind:string;symbol:string;timeframe?:string;preferredSource:string;selectedSource:string;differencePercent:number;occurredAt:string}>;
		providers:Array<{id:string;name:string;status:string;configured:boolean;capabilities:string[];responseTimeMs?:number|null;lastSuccessfulRequestAt?:string|null;rateLimitErrors?:number;errorCode?:string;healthScore?:number;errorRatePercent?:number;rateLimitStatus?:string}>;
		publicProviders:Array<{source:string;sampleSymbol:string;status:string;configured:boolean;feedType:string;available:boolean;responseTimeMs:number;lastSuccessfulUpdateAt:string|null;rateLimitStatus:string;errorCode?:string;httpStatus?:number|null}>;
	};
	identity:{status:string;adminReviewAvailable:ServiceStatus;externalVerification:'DISABLED'};
};
type ProviderDiagnosis={summary:string;issues:Array<{providerId:string;category:string;diagnosis:string;recommendation:string}>};

const statusClass=(status:string)=>['AVAILABLE','ACTIVE','PRIMARY_HEALTHY','CONFIGURED','HEALTHY','CONNECTED','AUTHENTICATED','FRESH','CURRENT','LIVE'].includes(status)?'text-profit':['DISABLED','NOT_CONFIGURED','NOT_CHECKED','UNKNOWN'].includes(status)?'muted':'text-loss';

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
	useEffect(()=>{
		void load();
		const timer=setInterval(()=>void load(),30_000);
		return ()=>clearInterval(timer);
	},[]);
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
				<p className="text-sm">Twelve Data stream: <b className={statusClass(data.marketData.stream.status)}>{data.marketData.stream.status}</b> · {data.marketData.stream.activeSubscriptions} subscriptions · Feed {data.marketData.stream.freshness} · {data.marketData.stream.latencyMs===null?'No feed latency':`${data.marketData.stream.latencyMs} ms latency`} · {data.marketData.stream.reconnectAttempts} reconnect attempts</p>
				<p className="text-sm">Automatic failover: <b className={statusClass(data.marketData.failoverStatus)}>{data.marketData.failoverStatus}</b></p>
				{data.marketData.providers.filter(provider=>provider.configured).map(provider=><p className="text-sm" key={provider.id}>{provider.name}: <b className={statusClass(provider.status)}>{provider.status}</b> · {provider.responseTimeMs===null||provider.responseTimeMs===undefined?'No latency sample':`${provider.responseTimeMs} ms`} · Health {provider.healthScore??'—'}/100 · Error rate {provider.errorRatePercent??'—'}% · Last success {provider.lastSuccessfulRequestAt?new Date(provider.lastSuccessfulRequestAt).toLocaleString():'none'} · Rate limit {provider.rateLimitStatus??provider.rateLimitErrors??'UNKNOWN'}{provider.errorCode?` · ${provider.errorCode}`:''}</p>)}
				{data.marketData.publicProviders.map(provider=><p className="text-sm" key={provider.source}>{provider.source} ({provider.sampleSymbol}): <b className={statusClass(provider.status)}>{provider.status}</b> · {provider.feedType} · {provider.responseTimeMs} ms · Rate limit {provider.rateLimitStatus}{provider.lastSuccessfulUpdateAt?` · Data ${new Date(provider.lastSuccessfulUpdateAt).toLocaleString()}`:''}{provider.errorCode?` · ${provider.errorCode}`:''}{provider.httpStatus?` · HTTP ${provider.httpStatus}`:''}</p>)}
				<p className="mt-2 text-sm">Asset-class coverage:</p>
				{Object.entries(data.marketData.assetClassCoverage).map(([assetClass,coverage])=><p className="text-sm" key={assetClass}>{assetClass}: {coverage.length?coverage.map(item=>`${item.provider} ${item.status}`).join(' · '):'No providers checked'}</p>)}
				<p className="mt-2 text-sm">Last successful request: {data.marketData.lastSuccessfulRequestAt?new Date(data.marketData.lastSuccessfulRequestAt).toLocaleString():'None'}</p>
				<p className="text-sm">Latest data timestamp: {data.marketData.lastDataAt?new Date(data.marketData.lastDataAt).toLocaleString():'None'}</p>
				<p className="text-sm">Data freshness: <b className={statusClass(data.marketData.freshness)}>{data.marketData.freshness}</b></p>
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