'use client';

import {useCallback,useEffect,useState} from 'react';
import {Activity,CheckCircle2,RefreshCw,ShieldCheck,WalletCards} from 'lucide-react';

type WalletPayeeType='MERCHANT'|'BILLER';
type WalletOperationType='TRANSFER'|'BILL_PAYMENT'|'MERCHANT_CHECKOUT'|'SUBSCRIPTION_PAYMENT'|'SCHEDULED_PAYMENT';
type Payee={id:string;code:string;name:string;type:WalletPayeeType;countryCode:string;currencies:string[];active:boolean};
type Policy={id:string;accountMode:'DEMO'|'REAL';operationType:WalletOperationType;currency:string;enabled:boolean;minimumAmount:string|number;maximumAmount:string|number;dailyLimit:string|number;fixedFee:string|number;feePercent:string|number};
type Operation={id:string;userId:string;counterpartyUserId:string|null;accountMode:'DEMO'|'REAL';type:string;status:string;amount:string|number;feeAmount:string|number;currency:string;reference:string;description:string;failureCode:string|null;ledgerTransactionId:string|null;createdAt:string};
type Schedule={id:string;userId:string;accountMode:'DEMO'|'REAL';type:string;frequency:string;amount:string|number;currency:string;nextRunAt:string;active:boolean;runCount:number;maximumRuns:number|null;endsAt:string|null;description:string;user:{name:string|null;email:string};payee:{name:string;code:string}|null;counterpartyUser:{aureviaExchangeId:string}|null};
const types:WalletOperationType[]=['TRANSFER','BILL_PAYMENT','MERCHANT_CHECKOUT','SUBSCRIPTION_PAYMENT','SCHEDULED_PAYMENT'];
const payeeTypes:WalletPayeeType[]=['MERCHANT','BILLER'];

export default function AdminWalletOperationsPanel(){
	const [payees,setPayees]=useState<Payee[]>([]);
	const [policies,setPolicies]=useState<Policy[]>([]);
	const [operations,setOperations]=useState<Operation[]>([]);
	const [schedules,setSchedules]=useState<Schedule[]>([]);
	const [error,setError]=useState('');
	const [message,setMessage]=useState('');
	const [busy,setBusy]=useState(false);
	const [payee,setPayee]=useState<{code:string;name:string;type:WalletPayeeType;countryCode:string;currencies:string}>({code:'',name:'',type:'MERCHANT',countryCode:'US',currencies:'USD'});
	const [policy,setPolicy]=useState<{accountMode:'DEMO'|'REAL';operationType:WalletOperationType;currency:string;enabled:boolean;minimumAmount:string;maximumAmount:string;dailyLimit:string;fixedFee:string;feePercent:string}>({accountMode:'REAL',operationType:'TRANSFER',currency:'USD',enabled:true,minimumAmount:'0.01',maximumAmount:'10000',dailyLimit:'25000',fixedFee:'0',feePercent:'0'});
	const [refundReason,setRefundReason]=useState('');
	const [scheduleAuditNote,setScheduleAuditNote]=useState('');
	const [reconciliation,setReconciliation]=useState<Record<string,unknown>|null>(null);

	const load=useCallback(async()=>{
		try{
			const [payeeResponse,policyResponse,operationResponse,scheduleResponse]=await Promise.all([
				fetch('/api/admin/wallet/payees',{cache:'no-store'}),
				fetch('/api/admin/wallet/policies',{cache:'no-store'}),
				fetch('/api/admin/wallet/operations',{cache:'no-store'}),
				fetch('/api/admin/wallet/schedules',{cache:'no-store'}),
			]);
			const [payeeData,policyData,operationData,scheduleData]=await Promise.all([payeeResponse.json(),policyResponse.json(),operationResponse.json(),scheduleResponse.json()]);
			if(!payeeResponse.ok||!policyResponse.ok||!operationResponse.ok||!scheduleResponse.ok)throw new Error(payeeData.error||policyData.error||operationData.error||scheduleData.error||'Unable to load wallet controls.');
			setPayees(payeeData.payees||[]);setPolicies(policyData.policies||[]);setOperations(operationData.operations||[]);setSchedules(scheduleData.schedules||[]);setError('');
		}catch(exception){setError(exception instanceof Error?exception.message:'Wallet controls are unavailable.')}
	},[]);

	useEffect(()=>{void load()},[load]);

	async function createPayee(event:React.FormEvent<HTMLFormElement>){
		event.preventDefault();setBusy(true);setError('');setMessage('');
		try{
			const response=await fetch('/api/admin/wallet/payees',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({...payee,currencies:payee.currencies.split(',').map(value=>value.trim().toUpperCase()).filter(Boolean)})});
			const result=await response.json();if(!response.ok)throw new Error(result.error||'Unable to add payee.');
			setMessage('Internal payee created. It can receive only ledger transfers; no external service was connected.');
			setPayee({...payee,code:'',name:''});await load();
		}catch(exception){setError(exception instanceof Error?exception.message:'Unable to create the payee.')}
		finally{setBusy(false)}
	}

	async function setPayeeActive(item:Payee,active:boolean){
		setBusy(true);setError('');setMessage('');
		try{
			const response=await fetch('/api/admin/wallet/payees',{method:'PATCH',headers:{'content-type':'application/json'},body:JSON.stringify({id:item.id,active})});
			const result=await response.json();if(!response.ok)throw new Error(result.error||'Unable to update payee.');
			setMessage(`Internal payee ${active?'enabled':'disabled'}.`);await load();
		}catch(exception){setError(exception instanceof Error?exception.message:'Unable to update the payee.')}
		finally{setBusy(false)}
	}

	async function savePolicy(event:React.FormEvent<HTMLFormElement>){
		event.preventDefault();setBusy(true);setError('');setMessage('');
		try{
			const response=await fetch('/api/admin/wallet/policies',{method:'PUT',headers:{'content-type':'application/json'},body:JSON.stringify({
				...policy,minimumAmount:Number(policy.minimumAmount),maximumAmount:Number(policy.maximumAmount),dailyLimit:Number(policy.dailyLimit),fixedFee:Number(policy.fixedFee),feePercent:Number(policy.feePercent),
			})});
			const result=await response.json();if(!response.ok)throw new Error(result.error||'Unable to save wallet policy.');
			setMessage('Internal wallet fee and limit policy saved.');await load();
		}catch(exception){setError(exception instanceof Error?exception.message:'Unable to save the wallet policy.')}
		finally{setBusy(false)}
	}

	async function refund(operationId:string){
		const reason=refundReason.trim();
		if(reason.length<3){setError('Enter an audit reason of at least three characters before refunding.');return}
		setBusy(true);setError('');setMessage('');
		try{
			const response=await fetch('/api/admin/wallet/operations',{method:'POST',headers:{'content-type':'application/json','Idempotency-Key':crypto.randomUUID()},body:JSON.stringify({action:'REFUND',operationId,reason})});
			const result=await response.json();if(!response.ok)throw new Error(result.error||'Unable to refund the wallet operation.');
			setMessage(`Internal refund posted. Reference ${result.operation.reference}.`);setRefundReason('');await load();
		}catch(exception){setError(exception instanceof Error?exception.message:'Unable to refund the operation.')}
		finally{setBusy(false)}
	}

	async function reconcile(){
		setBusy(true);setError('');setMessage('');setReconciliation(null);
		try{
			const to=new Date();const from=new Date(to.getTime()-30*24*60*60_000);
			const response=await fetch('/api/admin/wallet/operations',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({action:'RECONCILE',accountMode:policy.accountMode,currency:policy.currency,from:from.toISOString(),to:to.toISOString()})});
			const result=await response.json();if(!response.ok)throw new Error(result.error||'Unable to reconcile the internal ledger.');
			setReconciliation(result.report);setMessage('Internal ledger reconciliation completed and recorded in the audit log.');
		}catch(exception){setError(exception instanceof Error?exception.message:'Unable to reconcile the ledger.')}
		finally{setBusy(false)}
	}

	async function cancelSchedule(schedule:Schedule){
		if(scheduleAuditNote.trim().length<3){setError('Enter an audit reason of at least three characters before cancelling a schedule.');return}
		setBusy(true);setError('');setMessage('');
		try{
			const response=await fetch('/api/admin/wallet/schedules',{method:'PATCH',headers:{'content-type':'application/json','Idempotency-Key':crypto.randomUUID()},body:JSON.stringify({id:schedule.id,note:scheduleAuditNote.trim()})});
			const result=await response.json();if(!response.ok)throw new Error(result.error||'Unable to cancel the internal schedule.');
			setMessage(`${schedule.type.replaceAll('_',' ')} for ${schedule.user.name||schedule.user.email} cancelled. No further ledger deductions will be scheduled.`);
			setScheduleAuditNote('');await load();
		}catch(exception){setError(exception instanceof Error?exception.message:'Unable to cancel the schedule.')}
		finally{setBusy(false)}
	}

	return <main className="account-page admin-wallet-operations">
		<header className="account-heading"><div><span className="account-kicker">ADMIN · INTERNAL LEDGER</span><h1>Wallet operations</h1><p>Manage internal payees, fee and limit policies, refunds, and ledger reconciliation. No financial provider or external payment rail is enabled.</p></div><button type="button" className="icon-action" aria-label="Refresh wallet operations" onClick={()=>void load()}><RefreshCw size={15}/></button></header>
		<div className="account-callout mb-4"><ShieldCheck size={17}/> Internal balances only. REAL activity is not a bank deposit or live-money payment. DEMO and REAL ledgers are separate; Day2 is not accessible here.</div>
		{error&&<div className="account-callout mb-3" role="alert">{error}</div>}
		{message&&<div className="account-callout mb-3" role="status"><CheckCircle2 size={16}/>{message}</div>}
		<div className="grid gap-5 lg:grid-cols-2">
			<section className="account-panel card p-5"><div className="account-panel-title"><div><span className="account-kicker">ADMIN-MANAGED DIRECTORY</span><h2><WalletCards size={17} className="gold"/> Internal payees</h2></div></div>
				<form className="grid gap-3" onSubmit={createPayee}>
					<div className="grid gap-3 sm:grid-cols-2"><label className="grid gap-1 text-sm">Code<input className="form-input" value={payee.code} onChange={event=>setPayee({...payee,code:event.target.value.toUpperCase()})} required maxLength={64}/></label><label className="grid gap-1 text-sm">Name<input className="form-input" value={payee.name} onChange={event=>setPayee({...payee,name:event.target.value})} required maxLength={120}/></label></div>
					<div className="grid gap-3 sm:grid-cols-3"><label className="grid gap-1 text-sm">Type<select className="form-input" value={payee.type} onChange={event=>setPayee({...payee,type:event.target.value as WalletPayeeType})}>{payeeTypes.map(type=><option key={type} value={type}>{type==='MERCHANT'?'Merchant':'Biller'}</option>)}</select></label><label className="grid gap-1 text-sm">Country code<input className="form-input" value={payee.countryCode} onChange={event=>setPayee({...payee,countryCode:event.target.value.toUpperCase()})} required maxLength={2}/></label><label className="grid gap-1 text-sm">Currencies<input className="form-input" value={payee.currencies} onChange={event=>setPayee({...payee,currencies:event.target.value})} placeholder="USD, EUR" required/></label></div>
					<button className="btn min-h-10" type="submit" disabled={busy}>Add internal payee</button>
				</form>
				<div className="mt-4 transaction-history-list">{payees.map(item=><div className="transaction-history-row" key={item.id}><span className="transaction-history-icon is-deposit"><WalletCards size={17}/></span><span className="transaction-history-main"><b>{item.name}</b><small>{item.code} · {item.type} · {item.countryCode} · {item.currencies.join(', ')}</small></span><button type="button" className="text-link" disabled={busy} onClick={()=>void setPayeeActive(item,!item.active)}>{item.active?'Disable':'Enable'}</button></div>)}</div>
			</section>

			<section className="account-panel card p-5"><div className="account-panel-title"><div><span className="account-kicker">ADMIN-CONFIGURABLE</span><h2><Activity size={17} className="gold"/> Fees and limits</h2></div></div>
				<form className="grid gap-3" onSubmit={savePolicy}>
					<div className="grid gap-3 sm:grid-cols-3"><label className="grid gap-1 text-sm">Wallet<select className="form-input" value={policy.accountMode} onChange={event=>setPolicy({...policy,accountMode:event.target.value as typeof policy.accountMode})}><option>REAL</option><option>DEMO</option></select></label><label className="grid gap-1 text-sm">Operation<select className="form-input" value={policy.operationType} onChange={event=>setPolicy({...policy,operationType:event.target.value as WalletOperationType})}>{types.map(type=><option key={type} value={type}>{type.replaceAll('_',' ')}</option>)}</select></label><label className="grid gap-1 text-sm">Currency<input className="form-input" value={policy.currency} onChange={event=>setPolicy({...policy,currency:event.target.value.toUpperCase()})} maxLength={3}/></label></div>
					<div className="grid gap-3 sm:grid-cols-2"><label className="grid gap-1 text-sm">Minimum<input className="form-input" type="number" min="0.01" step="any" value={policy.minimumAmount} onChange={event=>setPolicy({...policy,minimumAmount:event.target.value})}/></label><label className="grid gap-1 text-sm">Per-operation maximum<input className="form-input" type="number" min="0.01" step="any" value={policy.maximumAmount} onChange={event=>setPolicy({...policy,maximumAmount:event.target.value})}/></label><label className="grid gap-1 text-sm">Daily limit<input className="form-input" type="number" min="0.01" step="any" value={policy.dailyLimit} onChange={event=>setPolicy({...policy,dailyLimit:event.target.value})}/></label><label className="grid gap-1 text-sm">Fixed fee<input className="form-input" type="number" min="0" step="any" value={policy.fixedFee} onChange={event=>setPolicy({...policy,fixedFee:event.target.value})}/></label><label className="grid gap-1 text-sm">Fee percent<input className="form-input" type="number" min="0" max="100" step="0.0001" value={policy.feePercent} onChange={event=>setPolicy({...policy,feePercent:event.target.value})}/></label><label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={policy.enabled} onChange={event=>setPolicy({...policy,enabled:event.target.checked})}/>Enabled</label></div>
					<button className="btn min-h-10" type="submit" disabled={busy}>Save policy</button>
				</form>
				<div className="mt-4 flex flex-wrap gap-2">{policies.map(item=><span className="status-pill" key={item.id}>{item.accountMode} · {item.operationType} · {item.currency}: {item.enabled?'enabled':'disabled'}</span>)}</div>
			</section>
		</div>

		<section className="account-panel card p-5 mt-5"><div className="account-panel-title"><div><span className="account-kicker">AUDIT & MONITORING</span><h2><Activity size={17} className="gold"/> Recent internal operations</h2></div><button className="button-secondary" type="button" disabled={busy} onClick={()=>void reconcile()}>Reconcile last 30 days</button></div>
			{operations.length?<div className="transaction-history-list">{operations.map(operation=><div className="transaction-history-row" key={operation.id}><span className="transaction-history-icon is-withdrawal"><WalletCards size={17}/></span><span className="transaction-history-main"><b>{operation.description}</b><small>{operation.accountMode} · {operation.type} · {operation.reference} · User {operation.userId}</small><time dateTime={operation.createdAt}>{new Date(operation.createdAt).toLocaleString()}</time></span><span className="transaction-history-amount">{operation.amount} {operation.currency}<small>{operation.status} · Fee {operation.feeAmount} {operation.currency}</small>{operation.status==='COMPLETED'&&operation.type!=='REFUND'&&<button type="button" className="text-link" disabled={busy} onClick={()=>void refund(operation.id)}>Full internal refund</button>}</span></div>)}</div>:<p className="account-panel-subtitle">No internal wallet operations have been recorded.</p>}
			<label className="mt-4 grid max-w-xl gap-1 text-sm">Refund audit reason<input className="form-input" value={refundReason} onChange={event=>setRefundReason(event.target.value)} maxLength={300} placeholder="Required for the selected operation"/></label>
			{reconciliation&&<pre className="mt-4 overflow-auto rounded bg-white/5 p-3 text-xs">{JSON.stringify(reconciliation,null,2)}</pre>}
			<p className="account-panel-subtitle mt-3">Refunds are atomic full reversals. They fail if the credited internal account no longer has the funds. Reconciliation compares debit/credit totals within each currency and stores the report in the audit log.</p>
		</section>
		<section className="account-panel card p-5 mt-5"><div className="account-panel-title"><div><span className="account-kicker">SUBSCRIPTION & SCHEDULE MANAGEMENT</span><h2><Activity size={17} className="gold"/> Internal recurring deductions</h2></div></div>
			<label className="mb-3 grid max-w-xl gap-1 text-sm">Cancellation audit note<input className="form-input" value={scheduleAuditNote} onChange={event=>setScheduleAuditNote(event.target.value)} maxLength={300} placeholder="Required before cancelling a schedule"/></label>
			{schedules.length?<div className="transaction-history-list">{schedules.map(schedule=><div className="transaction-history-row" key={schedule.id}><span className="transaction-history-icon is-withdrawal"><WalletCards size={17}/></span><span className="transaction-history-main"><b>{schedule.description}</b><small>{schedule.user.name||schedule.user.email} · {schedule.accountMode} · {schedule.frequency} · {schedule.runCount}{schedule.maximumRuns?`/${schedule.maximumRuns}`:''} runs · next {new Date(schedule.nextRunAt).toLocaleString()}</small><time>{schedule.payee?.name||schedule.counterpartyUser?.aureviaExchangeId||schedule.user.email}</time></span><span className="transaction-history-amount">{schedule.amount} {schedule.currency}<small>{schedule.type.replaceAll('_',' ')} · {schedule.active?'ACTIVE':'INACTIVE'}</small>{schedule.active&&<button type="button" className="text-link" disabled={busy||scheduleAuditNote.trim().length<3} onClick={()=>void cancelSchedule(schedule)}>Cancel recurring deduction</button>}</span></div>)}</div>:<p className="account-panel-subtitle">No recurring wallet deductions have been scheduled.</p>}
			<p className="account-panel-subtitle mt-3">Recurring subscriptions and scheduled payments are internal-only ledger deductions. Administrator cancellation is audited; it does not cancel any service outside Aurevia.</p>
		</section>
	</main>;
}
