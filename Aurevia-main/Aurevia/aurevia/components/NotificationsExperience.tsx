'use client';

import {useCallback,useEffect,useState} from 'react';
import {useRouter} from 'next/navigation';
import Link from 'next/link';
import {useSession} from 'next-auth/react';
import {Activity,Archive,Bell,Check,CheckCheck,CircleDollarSign,Info,LifeBuoy,Megaphone,RefreshCw,Search,ShieldCheck,Trash2,Undo2,UserRound,WalletCards} from 'lucide-react';
import Nav from '@/components/Nav';
import AureviaLoading from '@/components/AureviaLoading';
import {relativeTime} from '@/components/NotificationBell';
import {useLocale} from '@/lib/i18n-context';

type NotificationItem={id:string;type:string;title:string;message:string;isRead:boolean;archivedAt:string|null;canDelete:boolean;createdAt:string;relatedEntity:string|null;relatedId:string|null;actionUrl:string|null;deliveryStatuses?:Array<{channel:string;status:string}>};
type NotificationResponse={notifications:NotificationItem[];unreadCount:number};
type NotificationAction={action:'read';id:string}|{action:'read-all'}|{action:'archive'|'restore';id:string};
const iconByType:Record<string,typeof Bell>={ACCOUNT:UserRound,SECURITY:ShieldCheck,KYC:ShieldCheck,DEPOSIT:CircleDollarSign,WITHDRAWAL:WalletCards,TRADE:Activity,MARKET:Activity,SUPPORT:LifeBuoy,SYSTEM:Info,ANNOUNCEMENT:Megaphone};
const notificationCategories=[
	{label:'All activity',types:[] as string[]},
	{label:'Account',types:['ACCOUNT']},
	{label:'Security',types:['SECURITY','KYC']},
	{label:'Wallet',types:['DEPOSIT','WITHDRAWAL']},
	{label:'Markets',types:['TRADE','MARKET']},
	{label:'Support',types:['SUPPORT']},
	{label:'Announcements',types:['ANNOUNCEMENT']},
	{label:'System',types:['SYSTEM']},
];

function deliveryStatusLabel(status:string){
	switch(status){
		case 'SENT':return 'accepted by provider';
		case 'PENDING':
		case 'PROCESSING':return 'queued';
		case 'FAILED':return 'failed';
		case 'SKIPPED':return 'not sent';
		default:return status.toLowerCase();
	}
}

function deliveryChannelLabel(channel:string){
	if(channel==='WEB_PUSH')return 'Browser';
	return channel==='EMAIL'?'Email':'SMS';
}

export default function NotificationsExperience(){
	const router=useRouter();
	const {data:session}=useSession();
	const {translate}=useLocale();
	const [data,setData]=useState<NotificationResponse>({notifications:[],unreadCount:0});
	const [loading,setLoading]=useState(true);
	const [error,setError]=useState('');
	const [busy,setBusy]=useState(false);
	const [state,setState]=useState<'active'|'archived'>('active');
	const [category,setCategory]=useState('All activity');
	const [search,setSearch]=useState('');
	const [historyVisible,setHistoryVisible]=useState(true);
	const [historyPreferenceLoaded,setHistoryPreferenceLoaded]=useState(false);
	const [undoNotification,setUndoNotification]=useState<NotificationItem|null>(null);
	const [notice,setNotice]=useState('');

	const load=useCallback(async()=>{
		setLoading(true);setError('');
		try{const response=await fetch(`/api/notifications?limit=100&state=${state}`,{cache:'no-store'});const result=await response.json();if(!response.ok)throw new Error(result.error||'Unable to load notifications.');setData(result)}
		catch(exception){setError(exception instanceof Error?exception.message:'Unable to load notifications.')}
		finally{setLoading(false)}
	},[state]);
	useEffect(()=>{void load()},[load]);
	useEffect(()=>{
		const userId=session?.user?.id;
		if(!userId)return;
		const key=`aurevia-notification-history-visible:${userId}`;
		try{setHistoryVisible(localStorage.getItem(key)!=='false')}
		catch{setHistoryVisible(true)}
		setHistoryPreferenceLoaded(true);
	},[session?.user?.id]);
	useEffect(()=>{
		const userId=session?.user?.id;
		if(!userId||!historyPreferenceLoaded)return;
		try{localStorage.setItem(`aurevia-notification-history-visible:${userId}`,String(historyVisible))}
		catch(error){console.warn('Unable to persist notification history visibility.',error instanceof Error?error.name:'UnknownError')}
	},[historyPreferenceLoaded,historyVisible,session?.user?.id]);

	async function mark(action:NotificationAction){
		if(busy)return;setBusy(true);setError('');
		try{const response=await fetch('/api/notifications',{method:'PATCH',headers:{'content-type':'application/json'},body:JSON.stringify(action)});const result=await response.json();if(!response.ok)throw new Error(result.error||'Unable to update notifications.');if(action.action==='archive'||action.action==='restore')await load();else setData(current=>({unreadCount:result.unreadCount,notifications:current.notifications.map(item=>action.action==='read-all'||item.id===action.id?{...item,isRead:true}:item)}));window.dispatchEvent(new Event('aurevia:notifications'))}
		catch(exception){setError(exception instanceof Error?exception.message:'Unable to update notifications.')}
		finally{setBusy(false)}
	}
	async function moveToDeleteStation(item:NotificationItem){
		if(!item.isRead||!window.confirm(`Move “${item.title}” to your Delete Station? The notification and related account records will be retained.`))return;
		setBusy(true);setError('');
		try{const response=await fetch('/api/notifications',{method:'DELETE',headers:{'content-type':'application/json'},body:JSON.stringify({ids:[item.id]})});const result=await response.json();if(!response.ok)throw new Error(result.error||'Unable to move notification.');setData(current=>({...current,notifications:current.notifications.filter(candidate=>candidate.id!==item.id)}));setUndoNotification(item);setNotice('Moved to Delete Station. The original notification remains available to restore.')}
		catch(exception){setError(exception instanceof Error?exception.message:'Unable to move notification.')}
		finally{setBusy(false)}
	}
	async function undoMove(){
		if(!undoNotification||busy)return;
		setBusy(true);setError('');
		try{
			const response=await fetch('/api/activity/manage',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({action:'restore',items:[{source:'notification',id:undoNotification.id}]})});
			const result=await response.json();
			if(!response.ok||result.affected!==1)throw new Error(result.error||'Unable to restore notification.');
			setUndoNotification(null);
			setNotice('Notification restored to your inbox.');
			await load();
		}catch(exception){setError(exception instanceof Error?exception.message:'Unable to restore notification.')}
		finally{setBusy(false)}
	}

	async function open(item:NotificationItem){if(!item.isRead)await mark({action:'read',id:item.id});if(item.actionUrl)router.push(item.actionUrl)}

	const unreadInView=data.notifications.filter(item=>!item.isRead).length;
	const selectedCategory=notificationCategories.find(option=>option.label===category)||notificationCategories[0];
	const visibleNotifications=data.notifications.filter(item=>{
		const matchesCategory=!selectedCategory.types.length||selectedCategory.types.includes(item.type);
		const query=search.trim().toLocaleLowerCase();
		const matchesSearch=!query||`${item.title} ${item.message} ${item.type}`.toLocaleLowerCase().includes(query);
		return matchesCategory&&matchesSearch;
	});

	return <><Nav/><main className="account-page notifications-page">
		<header className="account-heading notifications-heading"><div><span className="account-kicker">{translate('notificationCenter')}</span><h1>{translate('notifications')}</h1></div><button type="button" className="icon-action" aria-label={translate('refreshNotifications')} onClick={()=>void load()}><RefreshCw size={15}/></button></header>
		<section className="notifications-overview" aria-label="Notification summary">
			<div className="notifications-overview-intro"><span><Bell size={16}/> YOUR ACTIVITY</span></div>
			<div className="notifications-overview-stats"><div><span>In this view</span><b>{loading?'—':data.notifications.length}</b><small>{state==='active'?'Inbox notifications':'Archived notifications'}</small></div><div><span>Unread</span><b>{loading?'—':unreadInView}</b><small>{state==='active'?'Ready for your attention':'In this archive'}</small></div></div>
		</section>
		{error&&<p className="mb-3 text-sm text-loss" role="alert">{error}</p>}
		<section className="account-panel card p-5 notifications-panel"><div className="account-panel-title notifications-panel-title"><div><h2><Bell size={17} className="gold"/> {translate('notificationHistory')}</h2><p className="account-panel-subtitle">{data.unreadCount?translate('unreadCount',{count:data.unreadCount}):translate('allCaughtUp')}</p></div><div className="notifications-panel-actions"><div className="notifications-state-tabs" role="group" aria-label="Notification location"><button type="button" aria-pressed={state==='active'} onClick={()=>setState('active')}>Inbox</button><button type="button" aria-pressed={state==='archived'} onClick={()=>setState('archived')}>Archived</button></div><button type="button" className="text-link notification-mark-all" disabled={busy||!data.unreadCount} onClick={()=>void mark({action:'read-all'})}><CheckCheck size={15}/> {translate('markAllRead')}</button><button type="button" className="button-secondary" aria-expanded={historyVisible} onClick={()=>setHistoryVisible(value=>!value)}>{historyVisible?'Hide history':'Show history'}</button><Link className="button-secondary" href="/deleted-items"><Trash2 size={14}/>Delete Station</Link></div></div>
			{notice&&<p className="mt-3 text-sm text-profit" role="status">{notice}{undoNotification&&<> · <button type="button" className="text-link underline" disabled={busy} onClick={()=>void undoMove()}>Undo</button></>}</p>}
			<div className="notifications-tools"><label className="notifications-search"><Search size={16}/><span className="sr-only">Search notifications</span><input type="search" value={search} onChange={event=>setSearch(event.target.value)} placeholder="Search title, message, or category"/></label><div className="notifications-categories" role="group" aria-label="Filter notifications by category">{notificationCategories.map(option=><button type="button" key={option.label} aria-pressed={category===option.label} onClick={()=>setCategory(option.label)}>{option.label}</button>)}</div></div>
			{!historyVisible
				?<div className="account-empty" role="status">Notification history is hidden in this view. Your records are unchanged.</div>
				:loading
					?<AureviaLoading variant="inline" label={translate('loadingNotifications')} className="account-empty"/>
					:visibleNotifications.length
						?<div className="notification-history-list">{visibleNotifications.map(item=>{
							const Icon=iconByType[item.type]||Info;
							return <article className={`notification-history-item ${item.isRead?'is-read':'is-unread'}`} key={item.id}>
								<span className={`notification-icon notification-type-${item.type.toLowerCase()}`}><Icon size={17}/></span>
								<button type="button" className="notification-history-copy" onClick={()=>void open(item)}>
									<span className="notification-history-heading"><b>{item.title}</b>{!item.isRead&&<i>{translate('new')}</i>}</span>
									<span>{item.message}</span>
									<time dateTime={item.createdAt} title={new Date(item.createdAt).toLocaleString()}>{relativeTime(item.createdAt)} · {new Date(item.createdAt).toLocaleString()}</time>
									{item.deliveryStatuses&&item.deliveryStatuses.length>0&&<span className="notification-delivery-statuses">{item.deliveryStatuses.map(delivery=><small key={delivery.channel}>{deliveryChannelLabel(delivery.channel)}: {deliveryStatusLabel(delivery.status)}</small>)}</span>}
								</button>
								<div className="flex gap-1">
									{!item.isRead&&<button type="button" className="icon-action notification-read-action" aria-label={translate('markAsRead',{title:item.title})} disabled={busy} onClick={()=>void mark({action:'read',id:item.id})}><Check size={15}/></button>}
									<button type="button" className="icon-action" aria-label={`${state==='archived'?'Restore':'Archive'} ${item.title}`} disabled={busy} onClick={()=>void mark({action:state==='archived'?'restore':'archive',id:item.id})}>{state==='archived'?<Undo2 size={15}/>:<Archive size={15}/>}</button>
									{item.canDelete?<button type="button" className="icon-action" aria-label={`Move ${item.title} to Delete Station`} disabled={busy} onClick={()=>void moveToDeleteStation(item)}><Trash2 size={15}/></button>:item.isRead&&<span className="text-xs muted">Delivery history retained</span>}
								</div>
							</article>;
						})}</div>
						:<div className="notification-empty-state">
							<Bell size={25} aria-hidden="true"/>
							<h3>{data.notifications.length?'No matching notifications':state==='archived'?'No archived notifications':translate('noNotificationsYet')}</h3>
							<p>{data.notifications.length?'Try a different search or category.':translate('updatesAppears')}</p>
							{(search||category!=='All activity')&&<button type="button" className="notifications-clear-filter" onClick={()=>{setSearch('');setCategory('All activity')}}>Clear filters</button>}
						</div>}
		</section>
	</main></>;
}