'use client';

import {useCallback,useEffect,useState} from 'react';
import {Activity,Plus,RefreshCw,ShieldCheck,WalletCards} from 'lucide-react';

type Address={id:string;asset:string;network:string;address:string;memo:string|null;displayName:string;instructions:string;minimumAmount:string|number;requiredConfirmations:number;uniqueMemoRequired:boolean;status:'ACTIVE'|'INACTIVE';createdAt:string;_count:{deposits:number}};
type Deposit={id:string;asset:string;network:string;receivingAddress:string;amount:string|number;intendedUsdAmount:string|number|null;creditedUsdAmount:string|number|null;transactionHash:string|null;confirmations:number;requiredConfirmations:number;status:string;adminNote:string|null;submittedAt:string;user:{name:string|null;email:string;aureviaExchangeId:string|null}};

const assets=['BTC','ETH','USDT','USDC'];
const networks=['Bitcoin','Ethereum','TRON','BNB Smart Chain','Polygon'];

export default function AdminCryptoDepositPanel(){
	const [addresses,setAddresses]=useState<Address[]>([]);
	const [deposits,setDeposits]=useState<Deposit[]>([]);
	const [form,setForm]=useState({asset:'BTC',network:'Bitcoin',address:'',memo:'',displayName:'',instructions:'',minimumAmount:'0',requiredConfirmations:'1',uniqueMemoRequired:false});
	const [error,setError]=useState('');
	const [message,setMessage]=useState('');
	const [busy,setBusy]=useState(false);
	const [reviewNote,setReviewNote]=useState('');
	const [confirmations,setConfirmations]=useState('0');
	const [creditUsd,setCreditUsd]=useState('');
	const [editingId,setEditingId]=useState('');

	const load=useCallback(async()=>{
		try{
			const [addressResponse,depositResponse]=await Promise.all([fetch('/api/admin/crypto/deposit-addresses',{cache:'no-store'}),fetch('/api/admin/crypto/deposits',{cache:'no-store'})]);
			const [addressData,depositData]=await Promise.all([addressResponse.json(),depositResponse.json()]);
			if(!addressResponse.ok||!depositResponse.ok)throw new Error(addressData.error||depositData.error||'Unable to load crypto deposits.');
			setAddresses(addressData.addresses||[]);setDeposits(depositData.deposits||[]);setError('');
		}catch(exception){setError(exception instanceof Error?exception.message:'Unable to load crypto deposits.')}
	},[]);
	useEffect(()=>{void load()},[load]);

	async function createAddress(event:React.FormEvent<HTMLFormElement>){
		event.preventDefault();setBusy(true);setError('');setMessage('');
		try{
			const payload={...form,minimumAmount:Number(form.minimumAmount),requiredConfirmations:Number(form.requiredConfirmations),memo:form.memo||undefined};
			const response=await fetch('/api/admin/crypto/deposit-addresses',{method:editingId?'PATCH':'POST',headers:{'content-type':'application/json'},body:JSON.stringify(editingId?{action:'UPDATE',id:editingId,...payload}:payload)});
			const result=await response.json();if(!response.ok)throw new Error(result.error||`Unable to ${editingId?'update':'add'} the address.`);
			setMessage(editingId?'Crypto deposit address updated.':'Crypto deposit address added. It is active only after review and will never be presented as proof of a deposit.');
			setEditingId('');setForm({...form,address:'',memo:'',displayName:'',instructions:''});await load();
		}catch(exception){setError(exception instanceof Error?exception.message:'Unable to add the address.')}
		finally{setBusy(false)}
	}

	function editAddress(address:Address){
		setEditingId(address.id);
		setForm({asset:address.asset,network:address.network,address:address.address,memo:address.memo||'',displayName:address.displayName,instructions:address.instructions,minimumAmount:String(address.minimumAmount),requiredConfirmations:String(address.requiredConfirmations),uniqueMemoRequired:address.uniqueMemoRequired});
		setMessage(`Editing ${address.displayName}.`);
	}

	async function setAddressStatus(address:Address,status:'ACTIVE'|'INACTIVE'){
		setBusy(true);setError('');
		try{
			const response=await fetch('/api/admin/crypto/deposit-addresses',{method:'PATCH',headers:{'content-type':'application/json'},body:JSON.stringify({action:'SET_STATUS',id:address.id,status})});
			const result=await response.json();if(!response.ok)throw new Error(result.error||'Unable to update address status.');
			setMessage(`Address ${status==='ACTIVE'?'activated':'deactivated'}.`);await load();
		}catch(exception){setError(exception instanceof Error?exception.message:'Unable to update address.')}
		finally{setBusy(false)}
	}

	async function deleteAddress(address:Address){
		setBusy(true);setError('');
		try{
			const response=await fetch('/api/admin/crypto/deposit-addresses',{method:'PATCH',headers:{'content-type':'application/json'},body:JSON.stringify({action:'DELETE',id:address.id})});
			const result=await response.json();if(!response.ok)throw new Error(result.error||'Unable to delete address.');
			setMessage('Safe inactive address deleted.');await load();
		}catch(exception){setError(exception instanceof Error?exception.message:'Unable to delete address.')}
		finally{setBusy(false)}
	}

	async function review(deposit:Deposit,action:'MARK_MANUAL_REVIEW'|'MARK_CONFIRMED'|'INITIATE_APPROVAL'|'APPROVE_CREDIT'|'REJECT'|'FAIL'){
		if(action==='REJECT'||action==='FAIL'){
			if(reviewNote.trim().length<3){setError('Enter a review reason before rejecting or failing a deposit.');return}
		}else if(reviewNote.trim().length<3){setError('Enter an independent review note before changing this deposit.');return}
		setBusy(true);setError('');
		try{
			const body:Record<string,string|number> = action==='REJECT'||action==='FAIL'?{action,id:deposit.id,reason:reviewNote.trim()}:{
				action,id:deposit.id,note:reviewNote.trim(),
				...(action==='MARK_CONFIRMED'?{confirmations:Number(confirmations)}:{}),
				...(action==='INITIATE_APPROVAL'||action==='APPROVE_CREDIT'?{creditedUsdAmount:Number(creditUsd||deposit.intendedUsdAmount||0),confirmations:Number(confirmations)}:{}),
			};
			const response=await fetch('/api/admin/crypto/deposits',{method:'PATCH',headers:{'content-type':'application/json'},body:JSON.stringify(body)});
			const result=await response.json();if(!response.ok)throw new Error(result.error||'Unable to review crypto deposit.');
			setMessage(action==='APPROVE_CREDIT'?'Second-administrator internal ledger credit posted.':'Crypto deposit review updated.');
			setReviewNote('');setCreditUsd('');await load();
		}catch(exception){setError(exception instanceof Error?exception.message:'Unable to review crypto deposit.')}
		finally{setBusy(false)}
	}

	return <main className="account-page admin-wallet-operations">
		<header className="account-heading"><div><span className="account-kicker">ADMIN · CRYPTO MANUAL REVIEW</span><h1>Crypto deposits</h1><p>Manage receiving addresses and independently reviewed deposit submissions. No blockchain provider or external settlement is implied.</p></div><button type="button" className="icon-action" aria-label="Refresh crypto deposits" onClick={()=>void load()}><RefreshCw size={15}/></button></header>
		<div className="account-callout mb-4"><ShieldCheck size={17}/> Deposit addresses are application data. Users cannot prove payment by submitting a hash or copying an address. A transaction requires independent administrator evidence and a second administrator for the ledger credit.</div>
		{error&&<div className="account-callout mb-3" role="alert">{error}</div>}
		{message&&<div className="account-callout mb-3" role="status">{message}</div>}
		<div className="grid gap-5 lg:grid-cols-2">
			<section className="account-panel card p-5">
				<div className="account-panel-title"><div><span className="account-kicker">RECEIVING DIRECTORY</span><h2><WalletCards size={17} className="gold"/> Addresses</h2></div></div>
				<form className="grid gap-3" onSubmit={createAddress}>
					<div className="grid gap-3 sm:grid-cols-2"><label className="grid gap-1 text-sm">Asset<select className="form-input" value={form.asset} onChange={event=>setForm({...form,asset:event.target.value,network:event.target.value==='BTC'?'Bitcoin':event.target.value==='ETH'?'Ethereum':form.network==='Bitcoin'?'Ethereum':form.network})}>{assets.map(asset=><option key={asset}>{asset}</option>)}</select></label><label className="grid gap-1 text-sm">Network<select className="form-input" value={form.network} onChange={event=>setForm({...form,network:event.target.value})}>{networks.map(network=><option key={network}>{network}</option>)}</select></label></div>
					<label className="grid gap-1 text-sm">Receiving address<input className="form-input" value={form.address} onChange={event=>setForm({...form,address:event.target.value})} required minLength={20} maxLength={512}/></label>
					<div className="grid gap-3 sm:grid-cols-2"><label className="grid gap-1 text-sm">Display name<input className="form-input" value={form.displayName} onChange={event=>setForm({...form,displayName:event.target.value})} required maxLength={120}/></label><label className="grid gap-1 text-sm">Memo / tag (optional)<input className="form-input" value={form.memo} onChange={event=>setForm({...form,memo:event.target.value})} maxLength={128}/></label></div>
					<label className="grid gap-1 text-sm">Deposit instructions<textarea className="form-input min-h-20" value={form.instructions} onChange={event=>setForm({...form,instructions:event.target.value})} required maxLength={1000}/></label>
					<div className="grid gap-3 sm:grid-cols-3"><label className="grid gap-1 text-sm">Minimum amount<input className="form-input" type="number" min="0" step="any" value={form.minimumAmount} onChange={event=>setForm({...form,minimumAmount:event.target.value})}/></label><label className="grid gap-1 text-sm">Confirmations<input className="form-input" type="number" min="1" max="1000" value={form.requiredConfirmations} onChange={event=>setForm({...form,requiredConfirmations:event.target.value})}/></label><label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={form.uniqueMemoRequired} onChange={event=>setForm({...form,uniqueMemoRequired:event.target.checked})}/>Require unique memo</label></div>
					<button className="btn min-h-10" type="submit" disabled={busy}><Plus size={15}/>{editingId?'Save address changes':'Add address'}</button>
					{editingId&&<button className="button-secondary min-h-10" type="button" disabled={busy} onClick={()=>{setEditingId('');setForm({asset:'BTC',network:'Bitcoin',address:'',memo:'',displayName:'',instructions:'',minimumAmount:'0',requiredConfirmations:'1',uniqueMemoRequired:false});}}>Cancel edit</button>}
				</form>
				<div className="mt-4 transaction-history-list">{addresses.map(address=><div className="transaction-history-row" key={address.id}><span className="transaction-history-icon is-deposit"><WalletCards size={17}/></span><span className="transaction-history-main"><b>{address.displayName} · {address.asset} · {address.network}</b><small className="break-all">{address.address}</small><time>{new Date(address.createdAt).toLocaleString()} · {address.status} · {address._count.deposits} deposits</time></span><span className="flex flex-col items-end gap-1"><button type="button" className="text-link" disabled={busy} onClick={()=>editAddress(address)}>Edit</button><button type="button" className="text-link" disabled={busy} onClick={()=>void setAddressStatus(address,address.status==='ACTIVE'?'INACTIVE':'ACTIVE')}>{address.status==='ACTIVE'?'Deactivate':'Activate'}</button>{address.status==='INACTIVE'&&address._count.deposits===0&&<button type="button" className="text-link" disabled={busy} onClick={()=>void deleteAddress(address)}>Delete safely</button>}</span></div>)}</div>
			</section>
			<section className="account-panel card p-5">
				<div className="account-panel-title"><div><span className="account-kicker">NO AUTOMATIC BLOCKCHAIN VERIFICATION</span><h2><Activity size={17} className="gold"/> Review queue</h2></div></div>
				<label className="mb-3 grid gap-1 text-sm">Independent administrator review note<input className="form-input" value={reviewNote} onChange={event=>setReviewNote(event.target.value)} maxLength={500} placeholder="Required for manual review and credit actions"/></label>
				<div className="grid gap-3 mb-3 sm:grid-cols-2"><label className="grid gap-1 text-sm">Observed confirmations<input className="form-input" type="number" min="0" max="1000" value={confirmations} onChange={event=>setConfirmations(event.target.value)}/></label><label className="grid gap-1 text-sm">USD credit amount<input className="form-input" type="number" min="0.01" step="0.01" value={creditUsd} onChange={event=>setCreditUsd(event.target.value)} placeholder="Gross USD before 10% fee"/></label></div>
				<div className="transaction-history-list">{deposits.map(deposit=><div className="transaction-history-row" key={deposit.id}><span className="transaction-history-main"><b>{deposit.user.name||deposit.user.email}</b><small>{deposit.asset} · {deposit.network} · {deposit.status.replaceAll('_',' ')} · Hash: {deposit.transactionHash||'not submitted'}</small><time>{new Date(deposit.submittedAt).toLocaleString()} · Received address {deposit.receivingAddress.slice(0,18)}…</time></span><span className="transaction-history-amount">{deposit.amount} {deposit.asset}<small>{deposit.intendedUsdAmount?`Intended ${deposit.intendedUsdAmount} USD`: 'USD value not supplied'}</small></span><div className="flex flex-wrap justify-end gap-2">
					{!['CREDITED','REJECTED','FAILED'].includes(deposit.status)&&<>
						<button type="button" className="text-link" disabled={busy} onClick={()=>void review(deposit,'MARK_MANUAL_REVIEW')}>Manual review</button>
						<button type="button" className="text-link" disabled={busy} onClick={()=>void review(deposit,'MARK_CONFIRMED')}>Record confirmations</button>
						<button type="button" className="text-link" disabled={busy} onClick={()=>void review(deposit,'INITIATE_APPROVAL')}>First approval</button>
						<button type="button" className="text-link" disabled={busy} onClick={()=>void review(deposit,'APPROVE_CREDIT')}>Second approval / credit</button>
						<button type="button" className="text-link" disabled={busy} onClick={()=>void review(deposit,'REJECT')}>Reject</button>
						<button type="button" className="text-link" disabled={busy} onClick={()=>void review(deposit,'FAIL')}>Fail</button>
					</>}
				</div></div>)}</div>
				{deposits.length===0&&<p className="account-panel-subtitle">No crypto deposit submissions.</p>}
			</section>
		</div>
	</main>;
}
