'use client';

import {useCallback,useEffect,useMemo,useState} from 'react';
import Link from 'next/link';
import {ArrowLeft,Check,RefreshCw,X} from 'lucide-react';
import AdminNav from '@/components/AdminNav';
import {formatUsd} from '@/lib/currency-format';

type Funding={id:string;user:{email:string;name:string|null};approvalInitiatedBy?:{id:string;name:string|null;email:string}|null;completionInitiatedBy?:{id:string;name:string|null;email:string}|null;type:'DEPOSIT'|'WITHDRAWAL';accountMode:'DEMO'|'REAL';method:string;amount:string|number;creditedAmount:string|number|null;creditedCurrency:string|null;feeAmount?:string|number|null;feePercent?:string|number|null;currency:string;verifiedAt:string|null;status:string;createdAt:string;reviewedAt:string|null;settledAt:string|null;settlementReference:string|null;note:string|null;adminNote:string|null;hasReceipt:boolean};
type Decision='APPROVED'|'REJECTED'|'REQUEST_INFO';
type RequestFilter='ALL'|'DEPOSIT'|'WITHDRAWAL';
type FundingFilters={search:string;status:string;currency:string;dateFrom:string;dateTo:string};
const amount=(value:string|number,currency:string)=>currency.toUpperCase()==='USD'?formatUsd(value):`${Number(value).toLocaleString(undefined,{minimumFractionDigits:2,maximumFractionDigits:8})} ${currency}`;
const depositFee=(value:string|number)=>Math.round(Number(value)*10)/100;
const matchesFundingFilters=(item:Funding,filters:FundingFilters)=>{
	const term=filters.search.trim().toLowerCase();
	const date=new Date(item.createdAt).toISOString().slice(0,10);
	const matchesSearch=!term||`${item.id} ${item.user.name||''} ${item.user.email} ${item.status} ${item.accountMode} ${item.method} ${item.currency}`.toLowerCase().includes(term);
	return matchesSearch&&(filters.status==='ALL'||item.status===filters.status)&&(filters.currency==='ALL'||item.currency===filters.currency)&&(!filters.dateFrom||date>=filters.dateFrom)&&(!filters.dateTo||date<=filters.dateTo);
};

export default function AdminPayments(){
	const [queue,setQueue]=useState<Funding[]>([]);
	const [history,setHistory]=useState<Funding[]>([]);
	const [notes,setNotes]=useState<Record<string,string>>({});
	const [requestFilter,setRequestFilter]=useState<RequestFilter>('ALL');
	const [search,setSearch]=useState('');
	const [statusFilter,setStatusFilter]=useState('ALL');
	const [currencyFilter,setCurrencyFilter]=useState('ALL');
	const [dateFrom,setDateFrom]=useState('');
	const [dateTo,setDateTo]=useState('');
	const [loading,setLoading]=useState(true);
	const [busy,setBusy]=useState('');
	const [message,setMessage]=useState('');
	const [error,setError]=useState('');
	const load=useCallback(async(showLoading=true)=>{
		if(showLoading)setLoading(true);
		try{
			const typeQuery=requestFilter==='ALL'?'':`type=${requestFilter}`;
			const [pendingResponse,historyResponse]=await Promise.all([
				fetch(`/api/admin/funding${typeQuery?`?${typeQuery}`:''}`,{cache:'no-store'}),
				fetch(`/api/admin/funding?history=true${typeQuery?`&${typeQuery}`:''}`,{cache:'no-store'}),
			]);
			const [pendingData,historyData]=await Promise.all([pendingResponse.json(),historyResponse.json()]);
			if(!pendingResponse.ok||!historyResponse.ok)throw new Error('Administrator authorization required.');
			setQueue(pendingData);setHistory(historyData);setError('');
		}catch(exception){setError(exception instanceof Error?exception.message:'Unable to load internal funding records.')}
		finally{if(showLoading)setLoading(false)}
	},[requestFilter]);
	useEffect(()=>{
		const selected=new URLSearchParams(window.location.search).get('type');
		if(selected==='DEPOSIT'||selected==='WITHDRAWAL')setRequestFilter(selected);
	},[]);
	useEffect(()=>{void load();const timer=window.setInterval(()=>void load(false),10000);return()=>window.clearInterval(timer)},[load]);
	const historyOptions=useMemo(()=>({
		statuses:[...new Set([...history,...queue].map(item=>item.status))].sort(),
		currencies:[...new Set([...history,...queue].map(item=>item.currency))].sort(),
	}),[history,queue]);
	const visibleHistory=useMemo(()=>history.filter(item=>matchesFundingFilters(item,{search,status:statusFilter,currency:currencyFilter,dateFrom,dateTo})),[history,search,statusFilter,currencyFilter,dateFrom,dateTo]);
	const visibleQueue=useMemo(()=>queue.filter(item=>matchesFundingFilters(item,{search,status:statusFilter,currency:currencyFilter,dateFrom,dateTo})),[queue,search,statusFilter,currencyFilter,dateFrom,dateTo]);
	const reviewQueue=visibleQueue.filter(item=>item.status==='PENDING'||item.status==='PENDING_REVIEW');
	const withdrawalWorkflow=visibleHistory.filter(item=>item.type==='WITHDRAWAL'&&(item.status==='APPROVED'||item.status==='PROCESSING'));
	const pendingCount=reviewQueue.length;
	const approvedCount=withdrawalWorkflow.filter(item=>item.status==='APPROVED').length;
	const processingCount=withdrawalWorkflow.filter(item=>item.status==='PROCESSING').length;
	async function review(request:Funding,decision:Decision){
		if(busy)return;
		const note=notes[request.id]?.trim();
		if(decision==='REQUEST_INFO'&&(!note||note.length<3)){setError('Add an administrator review note of at least 3 characters.');return}
		setBusy(request.id);setError('');setMessage('');
		try{
			const response=await fetch('/api/admin/funding',{method:'PATCH',headers:{'content-type':'application/json'},body:JSON.stringify({id:request.id,decision,note:note||undefined})});
			const result=await response.json();if(!response.ok)throw new Error(result.error||'Unable to update this request.');
			if(result.approvalRequired){
				setQueue(current=>current.map(item=>item.id===request.id?{...item,...result}:item));
				setMessage(`Approval staged for ${request.user.email}. It is now awaiting a separate financial REVIEWER.`);
			}else if(decision==='REQUEST_INFO'){
				setQueue(current=>current.map(item=>item.id===request.id?{...item,status:result.status}:item));
			}else setQueue(current=>current.filter(item=>item.id!==request.id));
			if(!result.approvalRequired)setMessage(decision==='REQUEST_INFO'?`More information requested from ${request.user.email}.`:decision==='APPROVED'?`Internal REAL ${request.type.toLowerCase()} request approved for ${request.user.email}. ${request.type==='DEPOSIT'?'The 10% deposit fee was deducted and the net amount was credited.':'Funds remain reserved; no payout was marked complete.'}`:`Internal REAL ${request.type.toLowerCase()} request rejected for ${request.user.email}.`);
			await load(false);
		}catch(exception){setError(exception instanceof Error?exception.message:'Unable to update this request.')}
		finally{setBusy('')}
	}
	async function updateWithdrawal(request:Funding,action:'APPROVE'|'REJECT'|'REQUEST_INFO'|'PROCESS'|'COMPLETE'|'FAIL'){
		if(busy)return;
		const note=notes[request.id]?.trim();
		if(['REJECT','REQUEST_INFO','FAIL'].includes(action)&&!note){setError('Enter an administrator audit note for this action.');return}
		setBusy(request.id);setError('');setMessage('');
		try{
			const response=await fetch('/api/admin/funding/withdrawal',{method:'POST',headers:{'content-type':'application/json','Idempotency-Key':window.crypto.randomUUID()},body:JSON.stringify({id:request.id,action,note:note||undefined,confirmInternalPosting:action==='COMPLETE'?true:undefined})});
			const result=await response.json();if(!response.ok)throw new Error(result.error||'Unable to update withdrawal.');
			if(result.approvalRequired)setQueue(current=>current.map(item=>item.id===request.id?{...item,...result}:item));
			else if(['REJECT','FAIL','COMPLETE'].includes(action))setQueue(current=>current.filter(item=>item.id!==request.id));
			else setQueue(current=>current.map(item=>item.id===request.id?{...item,...result,status:result.status}:item));
			setMessage(result.approvalRequired?`${action==='APPROVE'?'Withdrawal approval':'Internal ledger posting'} staged; awaiting an independent financial REVIEWER.`:action==='APPROVE'?'Withdrawal approval confirmed; funds remain reserved for internal ledger processing.':action==='PROCESS'?'Withdrawal moved to internal processing.':action==='COMPLETE'?'Internal ledger withdrawal posted; no external payment or settlement occurred.':action==='FAIL'?'Withdrawal marked failed; reservation released without ledger debit.':action==='REJECT'?'Withdrawal rejected; reservation released without ledger debit.':'More information requested; no external payment was initiated.');
			await load(false);
		}catch(exception){setError(exception instanceof Error?exception.message:'Unable to update withdrawal.')}
		finally{setBusy('')}
	}
	return <><AdminNav/><main className="account-page admin-funding-page">
		<header className="account-heading"><div><span className="account-kicker">ADMINISTRATION · INTERNAL WALLET</span><h1>{requestFilter==='WITHDRAWAL'?'Withdrawal review':requestFilter==='DEPOSIT'?'Deposit review':'Deposit & withdrawal review'}</h1><p>The primary ADMIN stages requests; a separate financial REVIEWER confirms eligible ledger actions. No external bank, payment, or blockchain settlement is initiated.</p></div><div className="flex gap-2"><Link className="button-secondary" href="/admin"><ArrowLeft size={14}/> Admin home</Link><button className="icon-action" type="button" aria-label="Refresh funding records" onClick={()=>void load()} disabled={loading}><RefreshCw size={15}/></button></div></header>
		<div className="mb-4 flex flex-wrap gap-2" role="group" aria-label="Funding request type">
			{(['ALL','DEPOSIT','WITHDRAWAL'] as const).map(filter=><button key={filter} type="button" aria-pressed={requestFilter===filter} className={`btn min-h-10 ${requestFilter===filter?'bg-gold text-black':'bg-white/5'}`} onClick={()=>{setRequestFilter(filter);const url=new URL(window.location.href);if(filter==='ALL')url.searchParams.delete('type');else url.searchParams.set('type',filter);window.history.replaceState(null,'',url)}}>{filter==='ALL'?'All requests':filter==='DEPOSIT'?'Funding requests':'Withdrawals'}</button>)}
		</div>
		<section className="account-panel card mb-4 p-4" aria-label="Funding filters">
			<div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
				<label className="account-label">Search user or reference<input className="input mt-1 min-h-11" value={search} onChange={event=>setSearch(event.target.value)} placeholder="Name, email, request ID" maxLength={120}/></label>
				<label className="account-label">Status<select className="input mt-1 min-h-11" value={statusFilter} onChange={event=>setStatusFilter(event.target.value)}><option value="ALL">All statuses</option>{historyOptions.statuses.map(status=><option key={status} value={status}>{status.replaceAll('_',' ')}</option>)}</select></label>
				<label className="account-label">Currency<select className="input mt-1 min-h-11" value={currencyFilter} onChange={event=>setCurrencyFilter(event.target.value)}><option value="ALL">All currencies</option>{historyOptions.currencies.map(currency=><option key={currency} value={currency}>{currency}</option>)}</select></label>
				<label className="account-label">From date<input className="input mt-1 min-h-11" type="date" value={dateFrom} onChange={event=>setDateFrom(event.target.value)}/></label>
				<label className="account-label">To date<input className="input mt-1 min-h-11" type="date" value={dateTo} onChange={event=>setDateTo(event.target.value)}/></label>
				<button className="btn min-h-11 self-end bg-white/5" type="button" onClick={()=>{setSearch('');setStatusFilter('ALL');setCurrencyFilter('ALL');setDateFrom('');setDateTo('')}}>Clear filters</button>
			</div>
			<p className="mt-2 text-xs muted">Filters apply to both the review queue and the latest 200 history records loaded for this view.</p>
		</section>
		{message&&<p className="mb-3 text-sm text-profit" role="status">{message}</p>}{error&&<p className="mb-3 text-sm text-loss" role="alert">{error}</p>}
		<section className="account-panel card p-5"><div className="account-panel-title"><div><h2>{requestFilter==='DEPOSIT'?'Funding requests awaiting review':'Requests awaiting review'}</h2><p className="account-panel-subtitle">Accepted and rejected requests leave this queue immediately. Approved withdrawals move to the separate processing workflow below; their records remain in history.</p></div><span className="status-pill">{pendingCount} awaiting review · {approvedCount} approved · {processingCount} processing</span></div>
			{loading&&!queue.length?<p className="account-empty" role="status">Loading requests…</p>:reviewQueue.length?<div className="admin-funding-list">{reviewQueue.map(request=>{const demoRequest=request.accountMode==='DEMO';const withdrawal=request.type==='WITHDRAWAL';return <article className="admin-funding-row" key={request.id}>
				<div className="admin-funding-summary"><b>{request.type} · {request.accountMode} account</b><span>{amount(request.amount,request.currency)} requested · {request.status.replaceAll('_',' ')}</span>{request.approvalInitiatedBy&&<small>Staged by {request.approvalInitiatedBy.name||request.approvalInitiatedBy.email}; awaiting an independent financial reviewer.</small>}{request.completionInitiatedBy&&<small>Ledger posting staged by {request.completionInitiatedBy.name||request.completionInitiatedBy.email}; awaiting an independent financial reviewer.</small>}{request.type==='DEPOSIT'&&request.currency==='USD'&&['PENDING','PENDING_REVIEW'].includes(request.status)&&<small>On approval: 10% fee {amount(depositFee(request.amount),'USD')} · net credit {amount(Number(request.amount)-depositFee(request.amount),'USD')}</small>}{request.type==='DEPOSIT'&&request.feeAmount!==undefined&&request.feeAmount!==null&&<small>Recorded fee {request.feePercent??10}% · {amount(request.feeAmount,request.currency)} · net credited {amount(request.creditedAmount||0,request.creditedCurrency||request.currency)}</small>}{request.type==='WITHDRAWAL'&&request.feeAmount!==undefined&&request.feeAmount!==null&&<small>Gross reserved {amount(request.amount,request.currency)} · recorded internal commission {request.feePercent??10}% ({amount(request.feeAmount,request.currency)}) · net ledger debit {amount(request.creditedAmount??request.amount,request.creditedCurrency||request.currency)}.</small>}<small>{request.user.name||request.user.email} · {request.user.email}</small><small>{request.id} · {new Date(request.createdAt).toLocaleString()}</small></div>
				{demoRequest&&<p className="account-callout account-mode-notice">DEMO funding is disabled. Reject this legacy request to close it without changing the account balance.</p>}
				<label className="account-label">Administrator note<input className="input min-h-11" value={notes[request.id]||''} maxLength={500} onChange={event=>setNotes(current=>({...current,[request.id]:event.target.value}))} placeholder="Optional note; required when requesting information"/></label>
				{withdrawal?<div className="flex flex-wrap gap-2">{!demoRequest&&request.status==='PENDING_REVIEW'&&!request.approvalInitiatedBy&&<><button type="button" disabled={busy===request.id||request.currency!=='USD'} className="btn min-h-11 bg-profit px-4 text-black disabled:opacity-50" onClick={()=>void updateWithdrawal(request,'APPROVE')}><Check size={14}/>Stage for independent review</button><button type="button" disabled={busy===request.id} className="btn min-h-11 bg-loss px-4 text-white disabled:opacity-50" onClick={()=>void updateWithdrawal(request,'REJECT')}><X size={14}/>Reject</button><button type="button" disabled={busy===request.id||!notes[request.id]?.trim()} className="btn min-h-11 bg-white/5 px-4 disabled:opacity-50" onClick={()=>void updateWithdrawal(request,'REQUEST_INFO')}>Request information</button></>}{!demoRequest&&request.status==='PENDING_REVIEW'&&request.approvalInitiatedBy&&<p className="account-callout" role="status">Awaiting independent financial reviewer confirmation.</p>}{!demoRequest&&request.status==='APPROVED'&&<button type="button" disabled={busy===request.id} className="btn min-h-11 bg-gold px-4 text-black" onClick={()=>void updateWithdrawal(request,'PROCESS')}>Start internal processing</button>}{!demoRequest&&request.status==='PROCESSING'&&!request.completionInitiatedBy&&<><button type="button" disabled={busy===request.id} className="btn min-h-11 bg-profit px-4 text-black disabled:opacity-50" onClick={()=>void updateWithdrawal(request,'COMPLETE')}>Stage ledger posting for review</button><button type="button" disabled={busy===request.id||!notes[request.id]?.trim()} className="btn min-h-11 bg-loss px-4 text-white disabled:opacity-50" onClick={()=>void updateWithdrawal(request,'FAIL')}>Mark failed · release</button></>}{!demoRequest&&request.status==='PROCESSING'&&request.completionInitiatedBy&&<p className="account-callout" role="status">Awaiting independent financial reviewer confirmation.</p>}</div>:<div className="flex flex-wrap gap-2">{!demoRequest&&!request.approvalInitiatedBy&&<button type="button" disabled={busy===request.id||request.currency!=='USD'} className="btn min-h-11 bg-profit px-4 text-black disabled:opacity-50" onClick={()=>void review(request,'APPROVED')}><Check size={14}/>Stage credit for independent review</button>}{request.approvalInitiatedBy&&<p className="account-callout" role="status">Awaiting independent financial reviewer confirmation.</p>}<button type="button" disabled={busy===request.id} className="btn min-h-11 bg-loss px-4 text-white disabled:opacity-50" onClick={()=>void review(request,'REJECTED')}><X size={14}/>Reject</button>{!demoRequest&&<button type="button" disabled={busy===request.id||!notes[request.id]?.trim()} className="btn min-h-11 bg-white/5 px-4 disabled:opacity-50" onClick={()=>void review(request,'REQUEST_INFO')}>Request information</button>}</div>}
			</article>})}</div>:<p className="account-empty">{queue.length?'No requests awaiting review match these filters.':'No funding requests await review.'}</p>}
		</section>
		{requestFilter!=='DEPOSIT'&&<section className="account-panel card mt-4 p-5"><div className="account-panel-title"><div><h2>Approved withdrawals · internal processing</h2><p className="account-panel-subtitle">Approval reserves funds. Completion posts a balanced internal wallet debit and clearing entry only; no external payout or settlement occurs.</p></div><span className="status-pill">{withdrawalWorkflow.length} in workflow</span></div>
			{withdrawalWorkflow.length?<div className="admin-funding-list">{withdrawalWorkflow.map(request=><article className="admin-funding-row" key={request.id}>
				<div className="admin-funding-summary"><b>WITHDRAWAL · {request.accountMode} account</b><span>{amount(request.amount,request.currency)} requested · {request.status.replaceAll('_',' ')}</span><small>{request.user.name||request.user.email} · {request.user.email}</small><small>{request.id} · {new Date(request.createdAt).toLocaleString()}</small></div>
				<label className="account-label">Administrator note<input className="input min-h-11" value={notes[request.id]||''} maxLength={500} onChange={event=>setNotes(current=>({...current,[request.id]:event.target.value}))}/></label>
				{request.status==='APPROVED'?<button type="button" disabled={busy===request.id} className="btn min-h-11 bg-gold px-4 text-black" onClick={()=>void updateWithdrawal(request,'PROCESS')}>Start processing</button>:<>
					<div className="flex flex-wrap gap-2"><button type="button" disabled={busy===request.id} className="btn min-h-11 bg-profit px-4 text-black disabled:opacity-50" onClick={()=>void updateWithdrawal(request,'COMPLETE')}>Post internal ledger withdrawal</button><button type="button" disabled={busy===request.id||!notes[request.id]?.trim()} className="btn min-h-11 bg-loss px-4 text-white disabled:opacity-50" onClick={()=>void updateWithdrawal(request,'FAIL')}>Mark failed · release</button></div>
				</>}
			</article>)}</div>:<p className="account-empty">No approved withdrawals are awaiting processing.</p>}
		</section>}
		<section className="account-panel card mt-4 p-5"><div className="account-panel-title"><div><h2>Transaction history</h2><p className="account-panel-subtitle">Persisted request status for both isolated account modes.</p></div></div>
			<div className="account-table-wrap mt-4"><table className="account-table min-w-[760px]"><thead><tr><th>Reference</th><th>User</th><th>Account</th><th>Amount</th><th>Status</th><th>Updated</th></tr></thead><tbody>{visibleHistory.map(request=><tr key={request.id}><td className="font-mono text-xs">{request.id}</td><td>{request.user.name||request.user.email}<small className="block muted">{request.user.email}</small></td><td>{request.accountMode} · {request.type}</td><td>{request.type} · {amount(request.amount,request.currency)}{request.creditedAmount!==null&&request.creditedCurrency&&<small className="block muted">Credited {amount(request.creditedAmount,request.creditedCurrency)}</small>}</td><td><span className="status-pill">{request.status.replaceAll('_',' ')}{request.verifiedAt?' · VERIFIED':''}</span></td><td>{new Date(request.settledAt||request.reviewedAt||request.createdAt).toLocaleString()}</td></tr>)}{!visibleHistory.length&&<tr><td colSpan={6} className="account-empty">No matching funding records.</td></tr>}</tbody></table></div>
		</section>
	</main></>;
}