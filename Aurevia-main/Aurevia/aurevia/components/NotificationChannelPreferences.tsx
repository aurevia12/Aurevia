'use client';

import {useEffect,useState} from 'react';
import {Bell,LoaderCircle,Mail,MessageSquare,ShieldCheck} from 'lucide-react';

type Preferences={
	emailEnabled:boolean;
	smsEnabled:boolean;
	tradingAlerts:boolean;
	securityAlerts:boolean;
	accountAlerts:boolean;
	marketingAnnouncements:boolean;
};
type State={preferences:Preferences;availability:{email:boolean;sms:boolean;phoneVerified:boolean}};

async function parseResponse(response:Response){
	const result=await response.json();
	if(!response.ok)throw new Error(typeof result.error==='string'?result.error:'Unable to update notification preferences.');
	return result;
}

export default function NotificationChannelPreferences(){
	const [state,setState]=useState<State|null>(null);
	const [loading,setLoading]=useState(true);
	const [busy,setBusy]=useState(false);
	const [error,setError]=useState('');
	const [message,setMessage]=useState('');

	useEffect(()=>{
		let active=true;
		void fetch('/api/notifications/preferences',{cache:'no-store'})
			.then(parseResponse)
			.then((result:State)=>{if(active)setState(result)})
			.catch(exception=>{if(active)setError(exception instanceof Error?exception.message:'Unable to load notification preferences.')})
			.finally(()=>{if(active)setLoading(false)});
		return()=>{active=false};
	},[]);

	async function update(changes:Partial<Preferences>){
		if(!state||busy)return;
		setBusy(true);setError('');setMessage('');
		try{
			const response=await fetch('/api/notifications/preferences',{
				method:'PATCH',
				headers:{'content-type':'application/json'},
				body:JSON.stringify(changes),
			});
			const result=await parseResponse(response) as {preferences:Preferences};
			setState({...state,preferences:result.preferences});
			setMessage('Notification preferences saved.');
		}catch(exception){setError(exception instanceof Error?exception.message:'Unable to save notification preferences.')}
		finally{setBusy(false)}
	}

	const prefs=state?.preferences;
	return <section className="account-panel card p-5 notification-channel-preferences">
		<div className="account-panel-title"><div><h3>Email and SMS notifications</h3><p className="account-panel-subtitle">Choose optional delivery channels and the types of account updates you want sent outside Aurevia.</p></div><Bell size={18} className="gold" aria-hidden="true"/></div>
		{error&&<p className="account-callout" role="alert">{error}</p>}
		{message&&<p className="account-callout browser-push-success" role="status">{message}</p>}
		{loading?<p className="account-empty" role="status">Loading notification preferences…</p>:state&&<>
			<div className="browser-push-preferences">
				<label><input type="checkbox" checked={prefs?.emailEnabled??true} disabled={busy} onChange={event=>void update({emailEnabled:event.target.checked})}/><span><b><Mail size={14}/> Email notifications</b><small>{state.availability.email?'Account, trading, and opted-in announcement messages use the configured email service.':'Email delivery is not currently configured; in-app history remains available.'}</small></span></label>
				<label><input type="checkbox" checked={prefs?.smsEnabled??false} disabled={busy||(!state.availability.sms&&!prefs?.smsEnabled)} onChange={event=>void update({smsEnabled:event.target.checked})}/><span><b><MessageSquare size={14}/> SMS notifications</b><small>{state.availability.sms?'SMS requires an explicitly enabled Termii service and your verified phone number.':'SMS is unavailable until Termii is enabled and a valid phone number is verified.'}</small></span></label>
				<label><input type="checkbox" checked disabled/><span><b><ShieldCheck size={14}/> Critical security alerts</b><small>Required security alerts cannot be opted out of here. Email verification and password recovery settings are managed separately.</small></span></label>
			</div>
			<fieldset className="browser-push-preferences" disabled={busy}>
				<legend>Email and SMS categories</legend>
				<label><input type="checkbox" checked={prefs?.accountAlerts??true} onChange={event=>void update({accountAlerts:event.target.checked})}/><span><b>Account alerts</b><small>Deposit, withdrawal, and important account status updates.</small></span></label>
				<label><input type="checkbox" checked={prefs?.tradingAlerts??true} onChange={event=>void update({tradingAlerts:event.target.checked})}/><span><b>Trading alerts</b><small>Trade execution and position activity.</small></span></label>
				<label><input type="checkbox" checked={prefs?.marketingAnnouncements??false} onChange={event=>void update({marketingAnnouncements:event.target.checked})}/><span><b>Optional announcements</b><small>Promotional or non-essential platform announcements only.</small></span></label>
			</fieldset>
		</>}
		{busy&&<p className="account-callout" role="status"><LoaderCircle size={14} className="animate-spin"/> Saving preferences…</p>}
	</section>;
}
