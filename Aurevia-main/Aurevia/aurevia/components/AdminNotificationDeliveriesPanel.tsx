'use client';

import {useCallback,useEffect,useState} from 'react';
import {RefreshCw,TriangleAlert} from 'lucide-react';

type DeliveryCount={channel:string;status:string;count:number};
type FailedDelivery={id:string;channel:string;status:string;errorCode:string|null;createdAt:string;notificationId:string;type:string;notificationCreatedAt:string};
type DeliveryResults={counts:DeliveryCount[];failures:FailedDelivery[]};

function channelName(channel:string){
	if(channel==='WEB_PUSH')return 'Browser push';
	return channel==='EMAIL'?'Email':'SMS';
}

export default function AdminNotificationDeliveriesPanel(){
	const [data,setData]=useState<DeliveryResults|null>(null);
	const [loading,setLoading]=useState(true);
	const [error,setError]=useState('');

	const load=useCallback(async()=>{
		setLoading(true);setError('');
		try{
			const response=await fetch('/api/admin/notification-deliveries',{cache:'no-store'});
			const result=await response.json() as DeliveryResults&{error?:string};
			if(!response.ok)throw new Error(result.error||'Unable to load delivery results.');
			setData(result);
		}catch(exception){setError(exception instanceof Error?exception.message:'Unable to load delivery results.')}
		finally{setLoading(false)}
	},[]);

	useEffect(()=>{void load()},[load]);

	return <section className="account-panel p-5 admin-notification-deliveries">
		<div className="account-panel-title"><div><h2>Notification delivery results</h2><p className="account-panel-subtitle">Provider acceptance and failure history only; recipient addresses and phone numbers are never shown here.</p></div><button type="button" className="icon-action" aria-label="Refresh delivery results" onClick={()=>void load()}><RefreshCw size={15}/></button></div>
		{error&&<p className="account-callout" role="alert">{error}</p>}
		{loading&&!data?<p className="account-empty" role="status">Loading delivery results…</p>:data&&<>
			<div className="admin-notice-meta">
				{data.counts.length?data.counts.map(item=><span key={`${item.channel}:${item.status}`}>{channelName(item.channel)} · {item.status.toLowerCase()} · {item.count}</span>):<span>No provider deliveries recorded.</span>}
			</div>
			<h3 className="mt-4 flex items-center gap-2"><TriangleAlert size={15}/> Failed deliveries requiring review</h3>
			{data.failures.length?<div className="admin-notice-table-wrap"><table className="admin-notice-table"><thead><tr><th>Channel</th><th>Category</th><th>Error code</th><th>Delivery record</th><th>Created</th></tr></thead><tbody>{data.failures.map(item=><tr key={`${item.channel}:${item.id}`}><td>{channelName(item.channel)}</td><td>{item.type}</td><td>{item.errorCode||'Unknown provider error'}</td><td><code>{item.id}</code></td><td>{new Date(item.createdAt).toLocaleString()}</td></tr>)}</tbody></table></div>:<p className="account-empty">No failed deliveries.</p>}
		</>}
	</section>;
}
