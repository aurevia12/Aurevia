'use client';

import {useCallback,useEffect,useState} from 'react';
import {Check,RefreshCw,X} from 'lucide-react';

type Actor={name:string|null;email:string};
type Customer={name:string|null;email:string};
type FundingReview={kind:'FUNDING_DEPOSIT'|'WITHDRAWAL';stage:'APPROVAL'|'COMPLETION';id:string;type:string;status:string;amount:string;currency:string;createdAt:string;approvalInitiatedById?:string|null;completionInitiatedById?:string|null;approvalInitiatedBy?:Actor|null;completionInitiatedBy?:Actor|null;user:Customer};
type BankReview={id:string;reference:string;type:string;direction:string|null;status:string;amount:string;currency:string;sourceClassification:string;reason:string;createdAt:string;initiatedById:string|null;initiatedBy:Actor|null;user:Customer|null};
type CryptoReview={id:string;asset:string;network:string;status:string;creditedUsdAmount:string|null;feeUsdAmount:string|null;grossUsdAmount:string;createdAt:string;approvalInitiatedById:string|null;approvalInitiatedBy:Actor|null;user:Customer};
type Queue={deposits:FundingReview[];withdrawalApprovals:FundingReview[];withdrawalCompletions:FundingReview[];bankOperations:BankReview[];cryptoDeposits:CryptoReview[]};

const emptyQueue:Queue={deposits:[],withdrawalApprovals:[],withdrawalCompletions:[],bankOperations:[],cryptoDeposits:[]};
const money=(value:string|number,currency='USD')=>new Intl.NumberFormat(undefined,{style:'currency',currency,maximumFractionDigits:2}).format(Number(value));
const readable=(value:string)=>value.replaceAll('_',' ').toLowerCase().replace(/(^|\s)\S/g,letter=>letter.toUpperCase());
const date=(value:string)=>new Intl.DateTimeFormat(undefined,{dateStyle:'medium',timeStyle:'short'}).format(new Date(value));

export default function FinancialReviewQueue(){
	const [queue,setQueue]=useState<Queue>(emptyQueue);
	const [notes,setNotes]=useState<Record<string,string>>({});
	const [loading,setLoading]=useState(true);
	const [busy,setBusy]=useState('');
	const [error,setError]=useState('');
	const [notice,setNotice]=useState('');
	const load=useCallback(async()=>{
		setLoading(true);
		try{
			const response=await fetch('/api/admin/reviews/financial',{cache:'no-store'});
			const result=await response.json();
			if(!response.ok)throw new Error(result.error||'Unable to load financial reviews.');
			setQueue(result as Queue);setError('');
		}catch(exception){setError(exception instanceof Error?exception.message:'Unable to load financial reviews.')}
		finally{setLoading(false)}
	},[]);
	useEffect(()=>{void load()},[load]);

	async function submit(key:string,url:string,method:'PATCH'|'POST',payload:Record<string,unknown>,message:string){
		if(busy)return;
		setBusy(key);setError('');setNotice('');
		try{
			const response=await fetch(url,{method,headers:{'content-type':'application/json',...(method==='POST'?{'Idempotency-Key':crypto.randomUUID()}:{})},body:JSON.stringify(payload)});
			const result=await response.json();
			if(!response.ok)throw new Error(result.error||'The financial review could not be completed.');
			setNotice(message);setNotes(current=>({...current,[key]:''}));await load();
		}catch(exception){setError(exception instanceof Error?exception.message:'The financial review could not be completed.')}
		finally{setBusy('')}
	}

	function noteFor(key:string){return notes[key]?.trim()||''}
	function setNote(key:string,value:string){setNotes(current=>({...current,[key]:value}))}
	function run(key:string,url:string,method:'PATCH'|'POST',payload:Record<string,unknown>,message:string){
		void submit(key,url,method,payload,message);
	}

	const hasReviews=queue.deposits.length+queue.withdrawalApprovals.length+queue.withdrawalCompletions.length+queue.bankOperations.length+queue.cryptoDeposits.length>0;
	return <main className="account-page admin-scope financial-review-page">
		<header className="account-heading"><div><span className="account-kicker">AUREVIA · FINANCIAL CONTROLS</span><h1>Independent financial review</h1><p>Confirm staged requests initiated by the primary ADMIN. This queue does not provide general administrator access.</p></div><button className="btn bg-white/5" type="button" onClick={()=>void load()} disabled={loading}><RefreshCw size={14}/>Refresh</button></header>
		{error&&<p className="card mb-4 border border-loss/30 p-4 text-sm" role="alert">{error}</p>}
		{notice&&<p className="card mb-4 border border-profit/30 p-4 text-sm text-profit" role="status">{notice}</p>}
		{loading&&!hasReviews?<p className="card p-5 text-sm muted" role="status">Loading staged financial reviews…</p>:!loading&&!error&&!hasReviews?<section className="card p-6 text-sm muted" role="status"><b className="text-base text-current">No financial reviews awaiting confirmation</b><p className="mt-1">New staged items will appear here.</p></section>:hasReviews?<>
			{queue.deposits.map(item=>{const key=`deposit-${item.id}`;return <article className="card financial-review-card" key={key}><div><span className="bank-status bank-status--pending">Deposit · awaiting review</span><h2>{item.user.name||item.user.email}</h2><p>{money(item.amount,item.currency)} · {date(item.createdAt)}</p><small>Reference {item.id} · initiated by {item.approvalInitiatedBy?.name||item.approvalInitiatedBy?.email||'primary ADMIN'}</small></div><div className="financial-review-actions"><label className="account-label">Optional review note<input className="input mt-1" value={notes[key]||''} maxLength={500} onChange={event=>setNote(key,event.target.value)}/></label><div className="flex flex-wrap gap-2"><button className="btn bg-profit text-black" type="button" disabled={busy===key} onClick={()=>run(key,'/api/admin/funding','PATCH',{id:item.id,decision:'APPROVED',note:noteFor(key)||undefined},'Deposit credit posted to the internal ledger.') }><Check size={14}/>Confirm credit</button><button className="btn bg-loss text-white" type="button" disabled={busy===key} onClick={()=>run(key,'/api/admin/funding','PATCH',{id:item.id,decision:'REJECTED',note:noteFor(key)||undefined},'Deposit request rejected.') }><X size={14}/>Reject</button></div></div></article>})}
			{queue.withdrawalApprovals.map(item=>{const key=`withdrawal-approval-${item.id}`;return <article className="card financial-review-card" key={key}><div><span className="bank-status bank-status--pending">Withdrawal · approval</span><h2>{item.user.name||item.user.email}</h2><p>{money(item.amount,item.currency)} · {date(item.createdAt)}</p><small>Reference {item.id} · initiated by {item.approvalInitiatedBy?.name||item.approvalInitiatedBy?.email||'primary ADMIN'}</small></div><div className="financial-review-actions"><label className="account-label">Review note<input className="input mt-1" value={notes[key]||''} maxLength={500} onChange={event=>setNote(key,event.target.value)} placeholder="Required to reject"/></label><div className="flex flex-wrap gap-2"><button className="btn bg-profit text-black" type="button" disabled={busy===key} onClick={()=>run(key,'/api/admin/funding/withdrawal','POST',{id:item.id,action:'APPROVE'},'Withdrawal approved; funds remain reserved.') }><Check size={14}/>Approve</button><button className="btn bg-loss text-white" type="button" disabled={busy===key||noteFor(key).length<3} onClick={()=>run(key,'/api/admin/funding/withdrawal','POST',{id:item.id,action:'REJECT',note:noteFor(key)},'Withdrawal rejected; reservation released.') }><X size={14}/>Reject</button></div></div></article>})}
			{queue.withdrawalCompletions.map(item=>{const key=`withdrawal-completion-${item.id}`;return <article className="card financial-review-card" key={key}><div><span className="bank-status bank-status--processing">Withdrawal · internal posting</span><h2>{item.user.name||item.user.email}</h2><p>{money(item.amount,item.currency)} · {date(item.createdAt)}</p><small>Reference {item.id} · posting confirmation staged by {item.completionInitiatedBy?.name||item.completionInitiatedBy?.email||'primary ADMIN'}</small></div><div className="financial-review-actions"><label className="account-label">Review note<input className="input mt-1" value={notes[key]||''} maxLength={500} onChange={event=>setNote(key,event.target.value)} placeholder="Required to mark failed"/></label><div className="flex flex-wrap gap-2"><button className="btn bg-profit text-black" type="button" disabled={busy===key} onClick={()=>run(key,'/api/admin/funding/withdrawal','POST',{id:item.id,action:'COMPLETE',confirmInternalPosting:true},'Internal ledger withdrawal posted. No external payout occurred.') }><Check size={14}/>Post ledger debit</button><button className="btn bg-loss text-white" type="button" disabled={busy===key||!noteFor(key)} onClick={()=>run(key,'/api/admin/funding/withdrawal','POST',{id:item.id,action:'FAIL',note:noteFor(key)},'Withdrawal failed; reservation released.') }><X size={14}/>Mark failed</button></div></div></article>})}
			{queue.bankOperations.map(item=>{const key=`bank-${item.id}`;return <article className="card financial-review-card" key={key}><div><span className="bank-status bank-status--pending">Bank operation · awaiting review</span><h2>{readable(item.type)} · {money(item.amount,item.currency)}</h2><p>{item.user?.name||item.user?.email||'Internal treasury'} · {readable(item.sourceClassification)} · {date(item.createdAt)}</p><small>Reference {item.reference} · initiated by {item.initiatedBy?.name||item.initiatedBy?.email||'primary ADMIN'} · {item.reason}</small></div><div className="flex flex-wrap gap-2"><button className="btn bg-profit text-black" type="button" disabled={busy===key} onClick={()=>run(key,`/api/admin/bank/operations/${item.id}`,'PATCH',{decision:'APPROVE'},'Bank operation posted atomically to the internal ledger.') }><Check size={14}/>Approve & post</button><button className="btn bg-loss text-white" type="button" disabled={busy===key} onClick={()=>run(key,`/api/admin/bank/operations/${item.id}`,'PATCH',{decision:'REJECT'},'Bank operation rejected without ledger posting.') }><X size={14}/>Reject</button></div></article>})}
			{queue.cryptoDeposits.map(item=>{const key=`crypto-${item.id}`;return <article className="card financial-review-card" key={key}><div><span className="bank-status bank-status--pending">Crypto deposit · manual review</span><h2>{item.user.name||item.user.email}</h2><p>{item.asset} · {item.network} · internal credit {money(item.creditedUsdAmount||0)} · fee {money(item.feeUsdAmount||0)}</p><small>Request {item.id} · initiated by {item.approvalInitiatedBy?.name||item.approvalInitiatedBy?.email||'primary ADMIN'} · {date(item.createdAt)}</small></div><div className="financial-review-actions"><label className="account-label">Review note<input className="input mt-1" value={notes[key]||''} maxLength={500} onChange={event=>setNote(key,event.target.value)} placeholder="Required for audit and rejection"/></label><div className="flex flex-wrap gap-2"><button className="btn bg-profit text-black" type="button" disabled={!!busy||noteFor(key).length<3} onClick={()=>run(key,'/api/admin/crypto/deposits','PATCH',{id:item.id,action:'APPROVE_CREDIT',note:noteFor(key)},'Crypto deposit credited to the internal ledger after manual review.') }><Check size={14}/>Confirm staged credit</button><button className="btn bg-loss text-white" type="button" disabled={!!busy||noteFor(key).length<3} onClick={()=>run(key,'/api/admin/crypto/deposits','PATCH',{id:item.id,action:'REJECT',reason:noteFor(key)},'Crypto deposit rejected without ledger credit.') }><X size={14}/>Reject</button></div></div></article>})}
		</>:null}
	</main>;
}
