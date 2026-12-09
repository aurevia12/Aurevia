'use client';

import {useCallback,useEffect,useMemo,useState} from 'react';
import {Copy,ShieldAlert,WalletCards} from 'lucide-react';
import Image from 'next/image';
import {useSession} from 'next-auth/react';

type Address={id:string;asset:string;network:string;address:string;memo:string|null;displayName:string;instructions:string;minimumAmount:string|number;requiredConfirmations:number;uniqueMemoRequired:boolean;qrDataUrl:string};
type Deposit={id:string;asset:string;network:string;receivingAddress:string;amount:string|number;status:string;transactionHash:string|null;submittedAt:string;creditedUsdAmount:string|number|null};

const assets=['BTC','ETH','USDT','USDC'] as const;

export default function WalletCryptoDepositExperience(){
	const {data:session,status}=useSession();
	const accountMode=session?.user?.accountMode;
	const [asset,setAsset]=useState('BTC');
	const [network,setNetwork]=useState('Bitcoin');
	const [addresses,setAddresses]=useState<Address[]>([]);
	const [addressId,setAddressId]=useState('');
	const [amount,setAmount]=useState('');
	const [intendedUsd,setIntendedUsd]=useState('');
	const [transactionHash,setTransactionHash]=useState('');
	const [memo,setMemo]=useState('');
	const [note,setNote]=useState('');
	const [deposits,setDeposits]=useState<Deposit[]>([]);
	const [error,setError]=useState('');
	const [message,setMessage]=useState('');
	const [busy,setBusy]=useState(false);

	const selected=addresses.find(item=>item.id===addressId)||null;
	const compatibleNetworks=useMemo(()=>asset==='BTC'?['Bitcoin']:asset==='ETH'?['Ethereum','BNB Smart Chain','Polygon']:['Ethereum','TRON','BNB Smart Chain','Polygon'],[asset]);

	const load=useCallback(async()=>{
		if(status!=='authenticated'||accountMode!=='REAL')return;
		try{
			const [addressResponse,depositResponse]=await Promise.all([
				fetch(`/api/wallet/crypto/deposit-addresses?asset=${encodeURIComponent(asset)}&network=${encodeURIComponent(network)}`,{cache:'no-store'}),
				fetch('/api/wallet/crypto/deposits',{cache:'no-store'}),
			]);
			const addressData=await addressResponse.json();
			const depositData=await depositResponse.json();
			if(addressResponse.ok)setAddresses(addressData.addresses||[]);
			else setAddresses([]);
			if(depositResponse.ok)setDeposits(depositData.deposits||[]);
		}catch(exception){setError(exception instanceof Error?exception.message:'Unable to load crypto deposit information.')}
	},[accountMode,asset,network,status]);

	useEffect(()=>{void load()},[load]);
	useEffect(()=>{if(!compatibleNetworks.includes(network))setNetwork(compatibleNetworks[0])},[compatibleNetworks,network]);
	useEffect(()=>{setAddressId('')},[asset,network]);

	async function copyAddress(){
		if(!selected)return;
		await navigator.clipboard.writeText(selected.address);
		setMessage('Complete receiving address copied.');
	}

	async function submit(event:React.FormEvent<HTMLFormElement>){
		event.preventDefault();
		if(!selected){setError('Select an active receiving address.');return}
		setBusy(true);setError('');setMessage('');
		try{
			const response=await fetch('/api/wallet/crypto/deposits',{method:'POST',headers:{'content-type':'application/json','Idempotency-Key':crypto.randomUUID()},body:JSON.stringify({addressId:selected.id,amount:Number(amount),intendedUsdAmount:intendedUsd?Number(intendedUsd):undefined,transactionHash:transactionHash.trim()||undefined,submittedMemo:memo.trim()||undefined,note:note.trim()||undefined})});
			const result=await response.json();
			if(!response.ok)throw new Error(result.error||'Unable to submit the deposit.');
			setMessage('Deposit details submitted for administrator manual review. No funds have been credited.');
			setAmount('');setIntendedUsd('');setTransactionHash('');setMemo('');setNote('');
			await load();
		}catch(exception){setError(exception instanceof Error?exception.message:'Unable to submit the deposit.')}
		finally{setBusy(false)}
	}

	if(status!=='authenticated'||accountMode!=='REAL')return null;

	return <section className="account-panel card p-5 mt-5" data-section="crypto-deposit">
		<div className="account-panel-title"><div><span className="account-kicker">REAL ACCOUNT · MANUAL REVIEW</span><h2><WalletCards size={17} className="gold"/> Crypto deposit</h2></div></div>
		<div className="account-callout mb-4"><ShieldAlert size={17}/> Sending an asset over the wrong network can result in permanent loss. The address only identifies a receiving location; Aurevia does not automatically verify or credit transfers. Administrators must manually verify evidence before any internal ledger credit.</div>
		{error&&<div className="account-callout mb-3" role="alert">{error}</div>}
		{message&&<div className="account-callout mb-3" role="status">{message}</div>}
		<div className="grid gap-4 md:grid-cols-2">
			<div className="grid gap-3">
				<div className="grid gap-3 sm:grid-cols-2">
					<label className="grid gap-1 text-sm">Cryptocurrency<select className="form-input" value={asset} onChange={event=>setAsset(event.target.value)}>{assets.map(value=><option key={value}>{value}</option>)}</select></label>
					<label className="grid gap-1 text-sm">Network<select className="form-input" value={network} onChange={event=>setNetwork(event.target.value)}>{compatibleNetworks.map(value=><option key={value}>{value}</option>)}</select></label>
				</div>
				<label className="grid gap-1 text-sm">Receiving address<select className="form-input" value={addressId} onChange={event=>setAddressId(event.target.value)}><option value="">Select an active address</option>{addresses.map(item=><option key={item.id} value={item.id}>{item.displayName} · {item.address.slice(0,14)}…</option>)}</select></label>
				{selected&&<div className="rounded border border-white/10 p-3">
					<div className="flex items-start gap-3"><Image src={selected.qrDataUrl} alt={`QR code for ${selected.asset} deposit address`} width={128} height={128} unoptimized className="h-32 w-32 rounded bg-white p-1"/><div className="min-w-0"><b>{selected.displayName}</b><p className="break-all text-sm">{selected.address}</p><button type="button" className="text-link mt-2 inline-flex items-center gap-1" onClick={()=>void copyAddress()}><Copy size={14}/>Copy complete address</button></div></div>
					{(selected.memo||selected.uniqueMemoRequired)&&<p className="mt-2 text-sm"><b>Memo / tag:</b> {selected.memo||'Unique memo required in your submission'}</p>}
					<p className="mt-2 text-sm">{selected.instructions}</p>
					<p className="mt-1 text-xs opacity-70">Minimum {selected.minimumAmount} {selected.asset} · {selected.requiredConfirmations} confirmations expected for independent verification</p>
				</div>}
			</div>
			<form className="grid gap-3" onSubmit={submit}>
				<label className="grid gap-1 text-sm">Intended crypto amount<input className="form-input" type="number" min="0" step="any" value={amount} onChange={event=>setAmount(event.target.value)} required/></label>
				<label className="grid gap-1 text-sm">Intended USD value (optional)<input className="form-input" type="number" min="0" step="any" value={intendedUsd} onChange={event=>setIntendedUsd(event.target.value)}/></label>
				<label className="grid gap-1 text-sm">Transaction hash (optional)<input className="form-input" value={transactionHash} onChange={event=>setTransactionHash(event.target.value)} maxLength={256} placeholder="Paste only if already submitted on-chain"/></label>
				<label className="grid gap-1 text-sm">Memo / destination tag (if required)<input className="form-input" value={memo} onChange={event=>setMemo(event.target.value)} maxLength={128}/></label>
				<label className="grid gap-1 text-sm">Review note (optional)<textarea className="form-input min-h-20" value={note} onChange={event=>setNote(event.target.value)} maxLength={500}/></label>
				<button className="btn min-h-10" type="submit" disabled={busy||!selected}>Submit for manual review</button>
			</form>
		</div>
		<div className="mt-5"><h3 className="font-semibold">Deposit history</h3>{deposits.length?<div className="transaction-history-list">{deposits.map(deposit=><div className="transaction-history-row" key={deposit.id}><span className="transaction-history-main"><b>{deposit.asset} · {deposit.network}</b><small>{deposit.receivingAddress.slice(0,16)}… · {deposit.status.replaceAll('_',' ')}</small><time>{new Date(deposit.submittedAt).toLocaleString()}</time></span><span className="transaction-history-amount">{deposit.amount} {deposit.asset}<small>{deposit.creditedUsdAmount?`${deposit.creditedUsdAmount} USD credited internally`: 'No automatic credit'}</small></span></div>)}</div>:<p className="account-panel-subtitle">No crypto deposit submissions.</p>}</div>
	</section>;
}
