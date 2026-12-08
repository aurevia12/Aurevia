'use client';

import {useCallback,useEffect,useMemo,useState} from 'react';
import Link from 'next/link';
import {ArrowDownLeft,ArrowUpRight,CalendarClock,CheckCircle2,RefreshCw,Repeat,Send,ShieldCheck,WalletCards} from 'lucide-react';
import {useSession} from 'next-auth/react';
import {formatUsd} from '@/lib/currency-format';
import {SUPPORTED_CURRENCIES} from '@/lib/config/simulation';

type Payee={id:string;code:string;name:string;type:'MERCHANT'|'BILLER';countryCode:string;currencies:string[]};
type WalletOperation={id:string;type:string;status:string;direction:'IN'|'OUT';amount:string|number;feeAmount:string|number;currency:string;reference:string;description:string;failureCode:string|null;createdAt:string;ledgerTransactionId:string|null;counterpartyExchangeId:string|null;payee:{name:string;code:string;type:string}|null};
type WalletSchedule={id:string;type:string;frequency:string;amount:string|number;currency:string;fixedFee:string|number;feePercent:string|number;description:string;nextRunAt:string;endsAt:string|null;maximumRuns:number|null;runCount:number;active:boolean;lastExecutedAt:string|null;counterpartyExchangeId:string|null;payee:{name:string;code:string}|null};
type Quote={amount:string|number;feeAmount:string|number;totalDebit:string|number;currency:string};
type WalletResponse={accountMode:'DEMO'|'REAL';operations:WalletOperation[];schedules:WalletSchedule[]};
type Beneficiary={id:string;nickname:string;aureviaExchangeId:string;status:'ACTIVE'|'REMOVED'};

const money=(value:string|number,currency:string)=>currency.toUpperCase()==='USD'
	?formatUsd(Number(value))
	:`${Number(value).toLocaleString(undefined,{minimumFractionDigits:2,maximumFractionDigits:8})} ${currency.toUpperCase()}`;
const newKey=()=>globalThis.crypto.randomUUID();

export default function WalletOperationsExperience(){
	const {data:session,status:sessionStatus}=useSession();
	const [payees,setPayees]=useState<Payee[]>([]);
	const [wallet,setWallet]=useState<WalletResponse|null>(null);
	const [error,setError]=useState('');
	const [message,setMessage]=useState('');
	const [loading,setLoading]=useState(false);
	const [busy,setBusy]=useState(false);
	const [operationType,setOperationType]=useState<'TRANSFER'|'BILL_PAYMENT'|'MERCHANT_CHECKOUT'>('TRANSFER');
	const [recipientExchangeId,setRecipientExchangeId]=useState('');
	const [payeeId,setPayeeId]=useState('');
	const [amount,setAmount]=useState('');
	const [currency,setCurrency]=useState('USD');
	const [quote,setQuote]=useState<Quote|null>(null);
	const [idempotencyKey,setIdempotencyKey]=useState('');
	const [scheduleType,setScheduleType]=useState<'SUBSCRIPTION_PAYMENT'|'SCHEDULED_PAYMENT'>('SCHEDULED_PAYMENT');
	const [scheduleTarget,setScheduleTarget]=useState<'WALLET'|'PAYEE'>('PAYEE');
	const [scheduleRecipient,setScheduleRecipient]=useState('');
	const [schedulePayee,setSchedulePayee]=useState('');
	const [scheduleAmount,setScheduleAmount]=useState('');
	const [scheduleCurrency,setScheduleCurrency]=useState('USD');
	const [frequency,setFrequency]=useState<'WEEKLY'|'MONTHLY'>('MONTHLY');
	const [scheduleQuote,setScheduleQuote]=useState<Quote|null>(null);
	const [scheduleKey,setScheduleKey]=useState('');
	const [beneficiaries,setBeneficiaries]=useState<Beneficiary[]>([]);
	const [beneficiaryId,setBeneficiaryId]=useState('');
	const [beneficiaryNickname,setBeneficiaryNickname]=useState('');

	const mode=session?.user?.accountMode;
	const availablePayees=useMemo(()=>payees.filter(payee=>payee.currencies.includes(currency)),[payees,currency]);
	const availableSchedulePayees=useMemo(()=>payees.filter(payee=>payee.currencies.includes(scheduleCurrency)),[payees,scheduleCurrency]);

	const load=useCallback(async()=>{
		if(sessionStatus!=='authenticated')return;
		setLoading(true);
		try{
			const [walletResponse,payeeResponse,beneficiaryResponse]=await Promise.all([
				fetch('/api/wallet/operations',{cache:'no-store'}),
				fetch('/api/wallet/payees',{cache:'no-store'}),
				fetch('/api/bank/beneficiaries',{cache:'no-store'}),
			]);
			const [walletData,payeeData,beneficiaryData]=await Promise.all([walletResponse.json(),payeeResponse.json(),beneficiaryResponse.json()]);
			if(!walletResponse.ok)throw new Error(walletData.error||'Wallet operations are unavailable.');
			if(!payeeResponse.ok)throw new Error(payeeData.error||'Internal payees are unavailable.');
			setWallet(walletData as WalletResponse);
			setPayees(Array.isArray(payeeData.payees)?payeeData.payees:[]);
			setBeneficiaries(Array.isArray(beneficiaryData.beneficiaries)?beneficiaryData.beneficiaries:[]);
			setError('');
		}catch(exception){
			setError(exception instanceof Error?exception.message:'Wallet services are unavailable.');
		}finally{setLoading(false)}
	},[sessionStatus]);

	useEffect(()=>{void load()},[load,mode]);

	async function getQuote(type:string,amountValue:string,currencyValue:string){
		const response=await fetch('/api/wallet/operations/quote',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({type,amount:amountValue,currency:currencyValue})});
		const result=await response.json();
		if(!response.ok)throw new Error(result.error||'Unable to calculate the internal fee.');
		return result as Quote;
	}

	async function previewOperation(event:React.FormEvent<HTMLFormElement>){
		event.preventDefault();
		setBusy(true);setError('');setMessage('');setQuote(null);
		try{
			const result=await getQuote(operationType,amount,currency);
			setQuote(result);
			setIdempotencyKey(newKey());
		}catch(exception){setError(exception instanceof Error?exception.message:'Unable to calculate the wallet fee.')}
		finally{setBusy(false)}
	}

	async function submitOperation(){
		if(!quote||!idempotencyKey)return;
		setBusy(true);setError('');setMessage('');
		try{
			const response=await fetch('/api/wallet/operations',{method:'POST',headers:{'content-type':'application/json','Idempotency-Key':idempotencyKey},body:JSON.stringify({
				type:operationType,amount,currency,expectedFeeAmount:quote.feeAmount,
				...(operationType==='TRANSFER'?{recipientExchangeId}:{payeeId}),
			})});
			const result=await response.json();
			if(!response.ok)throw new Error(result.error||'Wallet operation failed.');
			setMessage(`${result.operation.description} completed in the ${mode||'active'} internal wallet. Reference ${result.operation.reference}.`);
			setQuote(null);setAmount('');setRecipientExchangeId('');setPayeeId('');setIdempotencyKey('');
			await load();
		}catch(exception){setError(exception instanceof Error?exception.message:'Unable to complete the wallet operation.')}
		finally{setBusy(false)}
	}

	async function previewSchedule(event:React.FormEvent<HTMLFormElement>){
		event.preventDefault();
		setBusy(true);setError('');setMessage('');setScheduleQuote(null);
		try{
			const result=await getQuote(scheduleType,scheduleAmount,scheduleCurrency);
			setScheduleQuote(result);setScheduleKey(newKey());
		}catch(exception){setError(exception instanceof Error?exception.message:'Unable to calculate the recurring fee.')}
		finally{setBusy(false)}
	}

	async function createSchedule(){
		if(!scheduleQuote||!scheduleKey)return;
		setBusy(true);setError('');setMessage('');
		try{
			const response=await fetch('/api/wallet/schedules',{method:'POST',headers:{'content-type':'application/json','Idempotency-Key':scheduleKey},body:JSON.stringify({
				type:scheduleType,amount:scheduleAmount,currency:scheduleCurrency,frequency,expectedFeeAmount:scheduleQuote.feeAmount,
				...(scheduleTarget==='WALLET'?{recipientExchangeId:scheduleRecipient}:{payeeId:schedulePayee}),
			})});
			const result=await response.json();
			if(!response.ok)throw new Error(result.error||'Unable to create the recurring payment.');
			setMessage(`Internal schedule created. The first payment is planned for ${new Date(result.schedule.nextRunAt).toLocaleString()}.`);
			setScheduleQuote(null);setScheduleAmount('');setScheduleRecipient('');setSchedulePayee('');setScheduleKey('');
			await load();
		}catch(exception){setError(exception instanceof Error?exception.message:'Unable to create the schedule.')}
		finally{setBusy(false)}
	}

	async function cancelSchedule(id:string){
		setBusy(true);setError('');setMessage('');
		try{
			const response=await fetch(`/api/wallet/schedules/${encodeURIComponent(id)}`,{method:'DELETE'});
			const result=await response.json();
			if(!response.ok)throw new Error(result.error||'Unable to cancel the schedule.');
			setMessage('Internal wallet schedule cancelled.');
			await load();
		}catch(exception){setError(exception instanceof Error?exception.message:'Unable to cancel the schedule.')}
		finally{setBusy(false)}
	}

	async function saveBeneficiary(event:React.FormEvent<HTMLFormElement>) {
		event.preventDefault();
		setBusy(true);setError('');setMessage('');
		try{
			const response=await fetch('/api/bank/beneficiaries',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({aureviaExchangeId:beneficiaryId,nickname:beneficiaryNickname})});
			const result=await response.json();
			if(!response.ok)throw new Error(result.error||'Unable to save the beneficiary.');
			setMessage(`Internal beneficiary ${result.beneficiary.nickname} saved.`);
			setBeneficiaryId('');setBeneficiaryNickname('');
			await load();
		}catch(exception){setError(exception instanceof Error?exception.message:'Unable to save the beneficiary.')}
		finally{setBusy(false)}
	}

	async function removeBeneficiary(id:string){
		setBusy(true);setError('');setMessage('');
		try{
			const response=await fetch(`/api/bank/beneficiaries/${encodeURIComponent(id)}`,{method:'DELETE'});
			const result=await response.json();
			if(!response.ok)throw new Error(result.error||'Unable to remove the beneficiary.');
			setMessage('Internal beneficiary removed.');
			await load();
		}catch(exception){setError(exception instanceof Error?exception.message:'Unable to remove the beneficiary.')}
		finally{setBusy(false)}
	}

	if(sessionStatus!=='authenticated')return null;

	return <main className="account-page wallet-internal-services">
		<header className="account-heading"><div><span className="account-kicker">WALLET · {mode||'ACCOUNT'}</span><h1>Internal wallet services</h1><p>Transfers, bill payments, merchant checkout, subscriptions, and scheduled payments use only the selected Aurevia ledger.</p></div><button type="button" className="icon-action" aria-label="Refresh wallet services" onClick={()=>void load()}><RefreshCw size={15}/></button></header>
		<div className="account-callout mb-4"><ShieldCheck size={17}/> Internal balances only. No bank, payment gateway, biller, merchant, broker, crypto network, or external provider is contacted. REAL uses internal S2 accounting; DEMO and Day2 remain separate.</div>
		{error&&<div className="account-callout mb-4" role="alert">{error}</div>}
		{message&&<div className="account-callout mb-4" role="status"><CheckCircle2 size={16}/>{message}</div>}
		<div className="grid gap-5 lg:grid-cols-2">
			<section className="account-panel card p-5">
				<div className="account-panel-title"><div><span className="account-kicker">ONE-TIME PAYMENT</span><h2><Send size={17} className="gold"/> Pay from wallet</h2></div><span className="status-pill">{mode||'ACCOUNT'}</span></div>
				<form className="grid gap-3" onSubmit={previewOperation}>
					<label className="grid gap-1 text-sm">Payment type<select className="form-input" value={operationType} onChange={event=>{setOperationType(event.target.value as typeof operationType);setQuote(null)}}><option value="TRANSFER">Wallet-to-wallet transfer</option><option value="BILL_PAYMENT">Internal bill payment</option><option value="MERCHANT_CHECKOUT">Merchant checkout</option></select></label>
					{operationType==='TRANSFER'?<label className="grid gap-1 text-sm">Recipient Aurevia wallet ID<input className="form-input" list="saved-beneficiaries" value={recipientExchangeId} onChange={event=>{setRecipientExchangeId(event.target.value);setQuote(null)}} placeholder="Aurevia account reference" required/><datalist id="saved-beneficiaries">{beneficiaries.map(beneficiary=><option key={beneficiary.id} value={beneficiary.aureviaExchangeId}>{beneficiary.nickname}</option>)}</datalist></label>:<label className="grid gap-1 text-sm">Internal {operationType==='BILL_PAYMENT'?'biller':'merchant'}<select className="form-input" value={payeeId} onChange={event=>{setPayeeId(event.target.value);setQuote(null)}} required><option value="">Choose an approved internal payee</option>{availablePayees.filter(payee=>operationType==='BILL_PAYMENT'?payee.type==='BILLER':payee.type==='MERCHANT').map(payee=><option key={payee.id} value={payee.id}>{payee.name} · {payee.countryCode}</option>)}</select></label>}
					<div className="grid gap-3 sm:grid-cols-2"><label className="grid gap-1 text-sm">Amount<input className="form-input" type="number" min="0.01" step="any" value={amount} onChange={event=>{setAmount(event.target.value);setQuote(null)}} required/></label><label className="grid gap-1 text-sm">Currency<select className="form-input" value={currency} onChange={event=>{setCurrency(event.target.value);setQuote(null);setPayeeId('')}}>{SUPPORTED_CURRENCIES.map(value=><option key={value} value={value}>{value}</option>)}</select></label></div>
					{quote?<div className="account-callout"><span>Amount {money(quote.amount,currency)} · Fee {money(quote.feeAmount,currency)} · Total debit <b>{money(quote.totalDebit,currency)}</b></span><div className="mt-3 flex gap-2"><button type="button" className="btn min-h-10 bg-white/5" onClick={()=>setQuote(null)}>Change</button><button type="button" className="btn min-h-10" disabled={busy} onClick={()=>void submitOperation()}>{busy?'Posting…':'Confirm internal payment'}</button></div></div>:<button className="btn min-h-10" type="submit" disabled={busy||!amount||Number(amount)<=0}>{busy?'Preparing…':'Review fee and total'}</button>}
				</form>
			</section>

			<section className="account-panel card p-5">
				<div className="account-panel-title"><div><span className="account-kicker">AUTOMATED · INTERNAL ONLY</span><h2><CalendarClock size={17} className="gold"/> Recurring payments</h2></div><Repeat size={17}/></div>
				<form className="grid gap-3" onSubmit={previewSchedule}>
					<label className="grid gap-1 text-sm">Schedule type<select className="form-input" value={scheduleType} onChange={event=>{const value=event.target.value as typeof scheduleType;setScheduleType(value);setScheduleQuote(null);if(value==='SUBSCRIPTION_PAYMENT')setScheduleTarget('PAYEE')}}><option value="SCHEDULED_PAYMENT">Recurring payment</option><option value="SUBSCRIPTION_PAYMENT">Merchant subscription</option></select></label>
					{scheduleType==='SCHEDULED_PAYMENT'&&<label className="grid gap-1 text-sm">Recipient type<select className="form-input" value={scheduleTarget} onChange={event=>{setScheduleTarget(event.target.value as typeof scheduleTarget);setScheduleQuote(null)}}><option value="PAYEE">Internal biller or merchant</option><option value="WALLET">Aurevia wallet recipient</option></select></label>}
					{scheduleTarget==='WALLET'?<label className="grid gap-1 text-sm">Recipient Aurevia wallet ID<input className="form-input" list="saved-beneficiaries" value={scheduleRecipient} onChange={event=>{setScheduleRecipient(event.target.value);setScheduleQuote(null)}} required/></label>:<label className="grid gap-1 text-sm">Internal payee<select className="form-input" value={schedulePayee} onChange={event=>{setSchedulePayee(event.target.value);setScheduleQuote(null)}} required><option value="">Choose an approved internal payee</option>{availableSchedulePayees.filter(payee=>scheduleType==='SUBSCRIPTION_PAYMENT'?payee.type==='MERCHANT':true).map(payee=><option key={payee.id} value={payee.id}>{payee.name} · {payee.countryCode}</option>)}</select></label>}
					<div className="grid gap-3 sm:grid-cols-3"><label className="grid gap-1 text-sm">Amount<input className="form-input" type="number" min="0.01" step="any" value={scheduleAmount} onChange={event=>{setScheduleAmount(event.target.value);setScheduleQuote(null)}} required/></label><label className="grid gap-1 text-sm">Currency<select className="form-input" value={scheduleCurrency} onChange={event=>{setScheduleCurrency(event.target.value);setScheduleQuote(null);setSchedulePayee('')}}>{SUPPORTED_CURRENCIES.map(value=><option key={value} value={value}>{value}</option>)}</select></label><label className="grid gap-1 text-sm">Frequency<select className="form-input" value={frequency} onChange={event=>setFrequency(event.target.value as typeof frequency)}><option value="WEEKLY">Weekly</option><option value="MONTHLY">Monthly</option></select></label></div>
					{scheduleQuote?<div className="account-callout"><span>Per run: {money(scheduleQuote.amount,scheduleCurrency)} + {money(scheduleQuote.feeAmount,scheduleCurrency)} fee = {money(scheduleQuote.totalDebit,scheduleCurrency)} total. First run is at least five minutes from confirmation.</span><div className="mt-3 flex gap-2"><button type="button" className="btn min-h-10 bg-white/5" onClick={()=>setScheduleQuote(null)}>Change</button><button type="button" className="btn min-h-10" disabled={busy} onClick={()=>void createSchedule()}>{busy?'Saving…':'Confirm schedule'}</button></div></div>:<button className="btn min-h-10" type="submit" disabled={busy||!scheduleAmount||Number(scheduleAmount)<=0}>{busy?'Preparing…':'Review recurring fee'}</button>}
				</form>
			</section>
		</div>

		<section className="account-panel card p-5 mt-5">
			<div className="account-panel-title"><div><span className="account-kicker">REAL ACCOUNT · BENEFICIARY LIST</span><h2>Saved internal recipients</h2></div></div>
			<form className="mt-4 grid gap-3 sm:grid-cols-[1fr_1fr_auto]" onSubmit={saveBeneficiary}>
				<label className="grid gap-1 text-sm">Recipient Aurevia wallet ID<input className="form-input" value={beneficiaryId} onChange={event=>setBeneficiaryId(event.target.value)} minLength={4} maxLength={40} placeholder="Aurevia account reference" required/></label>
				<label className="grid gap-1 text-sm">Nickname<input className="form-input" value={beneficiaryNickname} onChange={event=>setBeneficiaryNickname(event.target.value)} minLength={2} maxLength={80} placeholder="Family, supplier, or customer" required/></label>
				<button className="btn mt-auto min-h-11" type="submit" disabled={busy||mode!== 'REAL'}>{busy?'Saving…':'Save beneficiary'}</button>
			</form>
			{beneficiaries.length?<div className="mt-4 transaction-history-list">{beneficiaries.map(beneficiary=><div className="transaction-history-row" key={beneficiary.id}><span className="transaction-history-main"><b>{beneficiary.nickname}</b><small>{beneficiary.aureviaExchangeId}</small></span><button type="button" className="text-link" disabled={busy} onClick={()=>void removeBeneficiary(beneficiary.id)}>Remove</button></div>)}</div>:<p className="account-panel-subtitle mt-4">No saved internal recipients. Saving a recipient does not authorize or execute a payment.</p>}
		</section>

		<section className="account-panel card p-5 mt-5">
			<div className="account-panel-title"><div><span className="account-kicker">RECENT POSTINGS</span><h2><WalletCards size={17} className="gold"/> Wallet operations</h2></div><Link className="text-link" href="/wallet/transactions">Full wallet history</Link></div>
			{loading&&!wallet?<p role="status">Loading internal wallet activity…</p>:wallet?.operations.length?<div className="transaction-history-list">{wallet.operations.slice(0,20).map(operation=><div className="transaction-history-row" key={operation.id}><span className={`transaction-history-icon ${operation.direction==='IN'?'is-deposit':'is-withdrawal'}`}>{operation.direction==='IN'?<ArrowDownLeft size={17}/>:<ArrowUpRight size={17}/>}</span><span className="transaction-history-main"><b>{operation.description}</b><small>{operation.reference}{operation.failureCode?` · ${operation.failureCode}`:''}</small><time dateTime={operation.createdAt}>{new Date(operation.createdAt).toLocaleString()}</time></span><span className="transaction-history-amount">{money(operation.amount,operation.currency)}<small>{operation.status} · Fee {money(operation.feeAmount,operation.currency)}</small></span></div>)}</div>:<div className="notification-empty-state"><WalletCards size={25}/><h3>No internal wallet payments yet</h3><p>Completed transfers, bills, merchant checkouts, subscriptions, and scheduled deductions appear here.</p></div>}
		</section>
		<section className="account-panel card p-5 mt-5">
			<div className="account-panel-title"><div><span className="account-kicker">AUTOMATION</span><h2><Repeat size={17} className="gold"/> Active schedules</h2></div></div>
			{wallet?.schedules.filter(schedule=>schedule.active).length?<div className="transaction-history-list">{wallet.schedules.filter(schedule=>schedule.active).map(schedule=><div className="transaction-history-row" key={schedule.id}><span className="transaction-history-icon is-deposit"><CalendarClock size={17}/></span><span className="transaction-history-main"><b>{schedule.description}</b><small>{schedule.frequency} · next run {new Date(schedule.nextRunAt).toLocaleString()} · {schedule.runCount} completed/attempted</small></span><span className="transaction-history-amount">{money(schedule.amount,schedule.currency)}<small>{schedule.type.replaceAll('_',' ')}</small><button type="button" className="text-link" disabled={busy} onClick={()=>void cancelSchedule(schedule.id)}>Cancel</button></span></div>)}</div>:<p className="account-panel-subtitle">No active schedules. Recurring payments are charged only from this {mode||'account'} ledger.</p>}
			<p className="account-panel-subtitle mt-3">Scheduled times use UTC. Missed runs are not backfilled; each schedule is attempted once per due interval to prevent catch-up charges.</p>
		</section>
	</main>;
}
