'use client';

import {useCallback,useEffect,useState} from 'react';
import {recoverEncryptionPrivateKey,type EncryptionIdentityRecord} from '@/lib/file-encryption';
import {getEncryptionPrivateKey,storeEncryptionPrivateKey} from '@/lib/browser-encryption-key-store';

type StoredIdentity=EncryptionIdentityRecord&{id:string};
type Stage='loading'|'unregistered'|'recovery-required'|'ready';

export default function FileEncryptionEnrollment({userId,onReadyChange}:{userId:string;onReadyChange?:(ready:boolean)=>void}){
	const [stage,setStage]=useState<Stage>('loading');
	const [identity,setIdentity]=useState<StoredIdentity|null>(null);
	const [recoveryInput,setRecoveryInput]=useState('');
	const [error,setError]=useState('');
	const [busy,setBusy]=useState(false);
	const [notice,setNotice]=useState('');

	const loadIdentity=useCallback(async()=>{
		setStage('loading');setError('');
		try{
			const response=await fetch('/api/encryption/identity',{cache:'no-store'});
			const result=await response.json();
			if(!response.ok)throw new Error(result.error||'Unable to check encryption setup.');
			if(!result.identity){setIdentity(null);setStage('unregistered');return}
			const stored=result.identity as StoredIdentity;
			setIdentity(stored);
			const localKey=await getEncryptionPrivateKey(userId,stored.version);
			setStage(localKey?'ready':'recovery-required');
		}catch(exception){
			setError(exception instanceof Error?exception.message:'Unable to check encryption setup.');
			setStage('unregistered');
		}
	},[userId]);

	useEffect(()=>{void loadIdentity()},[loadIdentity]);
	useEffect(()=>{onReadyChange?.(stage==='ready')},[onReadyChange,stage]);

	async function recoverIdentity(){
		if(!identity||busy)return;
		setBusy(true);setError('');setNotice('');
		try{
			const privateKey=await recoverEncryptionPrivateKey(userId,identity,recoveryInput.trim());
			await storeEncryptionPrivateKey(userId,identity.version,privateKey);
			setRecoveryInput('');setStage('ready');
			setNotice('This device can now open older files encrypted for this identity.');
		}catch(exception){setError(exception instanceof Error?exception.message:'Recovery failed. Check the recovery code and try again.')}
		finally{setBusy(false)}
	}

	if(stage==='loading')return <section className="account-callout" aria-label="Legacy file access"><span role="status">Checking access to older encrypted files…</span></section>;
	return <section className="account-panel card p-5" aria-labelledby="file-encryption-heading">
		<div className="account-panel-title"><div><h2 id="file-encryption-heading">Older encrypted files</h2><p className="account-panel-subtitle">New private-file uploads no longer require a browser encryption setup. Restore access here only for files encrypted before that change.</p></div></div>
		{stage==='unregistered'&&<div className="grid gap-3">
			<p className="text-sm muted">No older encrypted files are associated with a browser encryption identity on this account. You can upload new private files without setting one up.</p>
		</div>}
		{stage==='recovery-required'&&identity&&<form className="grid gap-3" onSubmit={event=>{event.preventDefault();void recoverIdentity()}}>
			<p className="text-sm muted">This device does not have the key for older encrypted files. Enter the recovery code you saved previously. It is used locally and is never sent to the server.</p>
			<label className="account-label">Recovery code
				<input className="input mt-1" autoComplete="off" spellCheck={false} value={recoveryInput} onChange={event=>setRecoveryInput(event.target.value)}/>
			</label>
			<button className="btn w-fit bg-gold text-black" type="submit" disabled={busy||!recoveryInput.trim()}>{busy?'Recovering…':'Restore access to older files'}</button>
		</form>}
		{stage==='ready'&&<p className="text-sm text-profit" role="status">{notice||'This device can open older files encrypted for this identity.'}</p>}
		{error&&<p className="text-sm text-loss" role="alert">{error}</p>}
		{stage==='unregistered'&&error&&<button type="button" className="text-link w-fit" onClick={()=>void loadIdentity()}>Retry access check</button>}
	</section>;
}
