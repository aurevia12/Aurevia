'use client';

import {useEffect,useMemo,useRef,useState} from 'react';
import Link from 'next/link';
import {useSession} from 'next-auth/react';
import {Activity,ArrowUpRight,RefreshCw,Star} from 'lucide-react';
import Nav from '@/components/Nav';
import AureviaLoading from '@/components/AureviaLoading';
import LivePriceChart from '@/components/LivePriceChart';
import {useLocale} from '@/lib/i18n-context';
import {fetchWithTimeout} from '@/lib/client-fetch';
import {MARKET_UI_REFRESH_INTERVAL_MS,getMarketAssetForTradingSymbol,isExternalMarketDataSource,type MarketCandle,type MarketQuote,type TimeframeId} from '@/lib/live-market';
import {applyMarketWatchlistSnapshot,getLegacyMarketWatchlistSnapshot,getMarketWatchlistSnapshot,mergeMarketWatchlistSnapshots,normalizeMarketWatchlistSnapshot,setMarketWatchlistUserScope,type MarketWatchlistSnapshot} from '@/lib/market-watchlists';

type Instrument={id:string;symbol:string;name:string;baseAsset:string;quoteAsset:string;price:string|number|null;change?:number;source:string;dataMode:'LIVE'|'UNAVAILABLE';marketStatus:string;isStale:boolean;lastUpdatedAt:string|null};
type ActivityItem={id:string;instrument:string;symbol?:string;side:'BUY'|'SELL';quantity:string|number;price:string|number;timestamp:string;createdAt?:string;accountMode:'DEMO'|'REAL';status:string};
type Connection='connecting'|'polling'|'offline';
type MarketHistory={candles:MarketCandle[];timeframe:TimeframeId;interval:string;source:string;isStale?:boolean;staleReason?:string};
const marketExperienceWatchlistId='market-experience';
type WatchlistSync={userId:string;revision:number;ready:boolean;lastSaved:string};

function marketWatchlistStorageKey(userId?:string|null){
	return userId?`aurevia-market-watchlist:${encodeURIComponent(userId)}`:'aurevia-market-watchlist';
}

function readStoredMarketWatchlistIds(userId?:string|null){
	try{
		const stored:unknown=JSON.parse(window.localStorage.getItem(marketWatchlistStorageKey(userId))||'[]');
		if(!Array.isArray(stored))return [];
		return [...new Set(stored.filter((id):id is string=>typeof id==='string'&&id.length>0))];
	}catch{return []}
}

function storeMarketWatchlistIds(ids:string[],userId?:string|null){
	window.localStorage.setItem(marketWatchlistStorageKey(userId),JSON.stringify(ids));
}

function withMarketExperienceSymbols(snapshot:MarketWatchlistSnapshot,symbols:string[]){
	const existing=snapshot.watchlists.find(list=>list.id===marketExperienceWatchlistId);
	const watchlist={id:marketExperienceWatchlistId,name:'Markets',symbols:[...new Set(symbols)]};
	const watchlists=existing
		?snapshot.watchlists.map(list=>list.id===marketExperienceWatchlistId?watchlist:list)
		:[...snapshot.watchlists,watchlist];
	return {...snapshot,watchlists,activeWatchlistId:snapshot.activeWatchlistId||watchlists[0].id};
}

function mergeActivity(current:ActivityItem[],incoming:ActivityItem[]){
	const byId=new Map<string,ActivityItem>();
	for(const item of [...incoming,...current])byId.set(item.id,item);
	return [...byId.values()].sort((a,b)=>new Date(b.timestamp||b.createdAt||0).getTime()-new Date(a.timestamp||a.createdAt||0).getTime()).slice(0,30);
}

export default function MarketExperience(){
	const {data:session,status:sessionStatus}=useSession();
	const {translate}=useLocale();
	const accountMode=sessionStatus==='authenticated'?session?.user?.accountMode||null:null;
	const [markets,setMarkets]=useState<Instrument[]>([]);
	const [watchlistIds,setWatchlistIds]=useState<string[]>([]);
	const [watchlistSyncError,setWatchlistSyncError]=useState('');
	const watchlistSync=useRef<WatchlistSync>({userId:'',revision:0,ready:false,lastSaved:''});
	const [activity,setActivity]=useState<ActivityItem[]>([]);
	const [selectedId,setSelectedId]=useState('');
	const [chartTimeframe,setChartTimeframe]=useState<TimeframeId>('1m');
	const [chartHistory,setChartHistory]=useState<MarketHistory|null>(null);
	const [chartQuote,setChartQuote]=useState<MarketQuote>();
	const [chartLoading,setChartLoading]=useState(false);
	const [chartError,setChartError]=useState('');
	const [chartRetry,setChartRetry]=useState(0);
	const [connection,setConnection]=useState<Connection>('connecting');
	const [loading,setLoading]=useState(true);
	const [error,setError]=useState('');
	const [retryCount,setRetryCount]=useState(0);
	const selected=markets.find(item=>item.id===selectedId)||markets[0];
	const chartAssetId=getMarketAssetForTradingSymbol(selected?.symbol||'')?.id||(!selected?'BTC':undefined);
	const isReal=accountMode==='REAL';
	const isDemo=accountMode==='DEMO';
	const sortedActivity=useMemo(()=>activity.slice(0,30),[activity]);
	const watchedMarkets=markets.filter(item=>watchlistIds.includes(item.id));

	useEffect(()=>{
		if(!chartAssetId){setChartHistory(null);setChartLoading(false);setChartError('');return}
		let active=true;
		let inFlight=false;
		const controller=new AbortController();
		setChartHistory(null);setChartLoading(true);setChartError('');
		const load=async()=>{
			if(inFlight||document.visibilityState==='hidden')return;
			inFlight=true;
			try{
				const response=await fetchWithTimeout(`/api/live-markets/${encodeURIComponent(chartAssetId)}?timeframe=${chartTimeframe}`,{cache:'no-store',signal:controller.signal},8_000);
				const result=await response.json() as MarketHistory&{error?:string};
				if(!response.ok)throw new Error(result.error||'Provider chart history is unavailable.');
				if(!isExternalMarketDataSource(result.source))throw new Error('External market history is unavailable.');
				if(active)setChartHistory(result);
			}catch(exception){
				if(active&&!controller.signal.aborted){setChartHistory(null);setChartError(exception instanceof Error?exception.message:'Provider chart history is unavailable.')}
			}finally{inFlight=false;if(active)setChartLoading(false)}
		};
		void load();
		const timer=window.setInterval(()=>void load(),chartTimeframe==='1m'||chartTimeframe==='5m'?30_000:60_000);
		return()=>{active=false;controller.abort();window.clearInterval(timer)};
	},[chartAssetId,chartRetry,chartTimeframe]);

	useEffect(()=>{
		if(!chartAssetId){setChartQuote(undefined);return}
		let active=true;
		let inFlight=false;
		const controller=new AbortController();
		const load=async()=>{
			if(inFlight||document.visibilityState==='hidden')return;
			inFlight=true;
			try{
				const response=await fetchWithTimeout(`/api/live-markets?symbols=${encodeURIComponent(chartAssetId)}`,{cache:'no-store',signal:controller.signal},6_000);
				const result=await response.json() as {quotes?:Array<MarketQuote|{asset:MarketQuote['asset'];error:string}>};
				if(!response.ok)throw new Error('Provider market quote is unavailable.');
				const quote=result.quotes?.find(item=>'price'in item) as MarketQuote|undefined;
				const age=quote?Date.now()-Date.parse(quote.updatedAt):Infinity;
				if(!quote||!isExternalMarketDataSource(quote.source)||quote.isStale||age>5*60_000||age< -5_000)throw new Error('Provider market quote is unavailable.');
				if(active)setChartQuote(quote);
			}catch{if(active&&!controller.signal.aborted)setChartQuote(undefined)}
			finally{inFlight=false}
		};
		void load();
		const timer=window.setInterval(()=>void load(),30_000);
		return()=>{active=false;controller.abort();window.clearInterval(timer)};
	},[chartAssetId]);

	useEffect(()=>{
		if(sessionStatus==='loading')return;
		let active=true;
		const userId=sessionStatus==='authenticated'?session?.user?.id||'':'';
		watchlistSync.current={userId,revision:0,ready:false,lastSaved:''};
		if(userId)setWatchlistIds([]);
		void (async()=>{
			const localIds=readStoredMarketWatchlistIds(userId||null);
			if(!userId){
				await setMarketWatchlistUserScope(null);
				if(active){setWatchlistIds(localIds);setWatchlistSyncError('');}
				return;
			}
			await setMarketWatchlistUserScope(userId);
			const response=await fetchWithTimeout('/api/market/watchlists',{cache:'no-store'},8_000);
			if(!response.ok)throw new Error('Unable to restore saved market watchlists.');
			const remote=await response.json() as {state:unknown;revision:number};
			const marker=`aurevia-market-page-watchlist-synced:${userId}`;
			const hasImported=window.localStorage.getItem(marker)==='1';
			const legacyIds=hasImported?[]:readStoredMarketWatchlistIds();
			const remoteState=normalizeMarketWatchlistSnapshot(remote.state);
			let snapshot=hasImported&&remoteState
				?remoteState
				:mergeMarketWatchlistSnapshots(remoteState,getMarketWatchlistSnapshot(),getLegacyMarketWatchlistSnapshot());
			const serverList=snapshot.watchlists.find(list=>list.id===marketExperienceWatchlistId);
			const symbols=hasImported&&serverList
				?serverList.symbols
				:[...new Set([...(serverList?.symbols||[]),...localIds,...legacyIds])];
			snapshot=withMarketExperienceSymbols(snapshot,symbols);
			let savedResponse=await fetchWithTimeout('/api/market/watchlists',{
				method:'PUT',headers:{'content-type':'application/json'},
				body:JSON.stringify({revision:remote.revision,state:snapshot}),
			},8_000);
			if(savedResponse.status===409){
				const latestResponse=await fetchWithTimeout('/api/market/watchlists',{cache:'no-store'},8_000);
				if(!latestResponse.ok)throw new Error('Unable to refresh saved market watchlists.');
				const latest=await latestResponse.json() as {state:unknown;revision:number};
				const merged=mergeMarketWatchlistSnapshots(normalizeMarketWatchlistSnapshot(latest.state),snapshot);
				const reconciled=withMarketExperienceSymbols(merged,[...new Set([...symbols,...(merged.watchlists.find(list=>list.id===marketExperienceWatchlistId)?.symbols||[])])]);
				savedResponse=await fetchWithTimeout('/api/market/watchlists',{
					method:'PUT',headers:{'content-type':'application/json'},
					body:JSON.stringify({revision:latest.revision,state:reconciled}),
				},8_000);
				if(!savedResponse.ok)throw new Error('Unable to synchronize market watchlists.');
				const saved=await savedResponse.json() as {state:unknown;revision:number};
				const savedState=normalizeMarketWatchlistSnapshot(saved.state)||reconciled;
				applyMarketWatchlistSnapshot(savedState);
				watchlistSync.current={userId,revision:saved.revision,ready:true,lastSaved:JSON.stringify(savedState)};
				const restored=savedState.watchlists.find(list=>list.id===marketExperienceWatchlistId)?.symbols||[];
				storeMarketWatchlistIds(restored,userId);
				if(active){setWatchlistIds(restored);setWatchlistSyncError('');}
			}else{
				if(!savedResponse.ok)throw new Error('Unable to synchronize market watchlists.');
				const saved=await savedResponse.json() as {state:unknown;revision:number};
				const savedState=normalizeMarketWatchlistSnapshot(saved.state)||snapshot;
				applyMarketWatchlistSnapshot(savedState);
				watchlistSync.current={userId,revision:saved.revision,ready:true,lastSaved:JSON.stringify(savedState)};
				const restored=savedState.watchlists.find(list=>list.id===marketExperienceWatchlistId)?.symbols||[];
				storeMarketWatchlistIds(restored,userId);
				if(active){setWatchlistIds(restored);setWatchlistSyncError('');}
			}
			if(!hasImported)window.localStorage.removeItem('aurevia-market-watchlist');
			window.localStorage.setItem(marker,'1');
		})().catch(()=>{
			if(active){
				watchlistSync.current.ready=false;
				setWatchlistIds(readStoredMarketWatchlistIds(userId||null));
				setWatchlistSyncError('Cloud watchlists are unavailable. Your saved watchlist remains on this device.');
			}
		});
		return()=>{active=false};
	},[session?.user?.id,sessionStatus]);

	useEffect(()=>{
		const sync=watchlistSync.current;
		if(!session?.user?.id||!sync.ready||sync.userId!==session.user.id)return;
		const snapshot=withMarketExperienceSymbols(getMarketWatchlistSnapshot(),watchlistIds);
		const serialized=JSON.stringify(snapshot);
		if(serialized===sync.lastSaved)return;
		const timer=window.setTimeout(()=>{
			void (async()=>{
				let response=await fetchWithTimeout('/api/market/watchlists',{
					method:'PUT',headers:{'content-type':'application/json'},
					body:JSON.stringify({revision:sync.revision,state:snapshot}),
				},8_000);
				let savedState=snapshot;
				if(response.status===409){
					const latestResponse=await fetchWithTimeout('/api/market/watchlists',{cache:'no-store'},8_000);
					if(!latestResponse.ok)throw new Error('Unable to refresh saved market watchlists.');
					const latest=await latestResponse.json() as {state:unknown;revision:number};
					const merged=mergeMarketWatchlistSnapshots(normalizeMarketWatchlistSnapshot(latest.state),snapshot);
					savedState=withMarketExperienceSymbols(merged,[...new Set([...watchlistIds,...(merged.watchlists.find(list=>list.id===marketExperienceWatchlistId)?.symbols||[])])]);
					response=await fetchWithTimeout('/api/market/watchlists',{
						method:'PUT',headers:{'content-type':'application/json'},
						body:JSON.stringify({revision:latest.revision,state:savedState}),
					},8_000);
				}
				if(!response.ok)throw new Error('Unable to save market watchlists.');
				const saved=await response.json() as {state:unknown;revision:number};
				const normalized=normalizeMarketWatchlistSnapshot(saved.state)||savedState;
				watchlistSync.current={userId:session.user.id,revision:saved.revision,ready:true,lastSaved:JSON.stringify(normalized)};
				storeMarketWatchlistIds(normalized.watchlists.find(list=>list.id===marketExperienceWatchlistId)?.symbols||[],session.user.id);
				if(JSON.stringify(normalized)!==JSON.stringify(snapshot))applyMarketWatchlistSnapshot(normalized);
				setWatchlistSyncError('');
			})().catch(()=>setWatchlistSyncError('Cloud watchlists could not be updated. Your local changes remain saved on this device.'));
		},500);
		return()=>window.clearTimeout(timer);
	},[session?.user?.id,watchlistIds]);

	function toggleWatchlist(instrumentId:string){
		setWatchlistIds(current=>{
			const next=current.includes(instrumentId)?current.filter(id=>id!==instrumentId):[...current,instrumentId];
			storeMarketWatchlistIds(next,sessionStatus==='authenticated'?session?.user?.id:null);
			return next;
		});
	}

	useEffect(()=>{
		setActivity([]);
	},[isReal]);

	useEffect(()=>{
		if(sessionStatus==='loading')return;
		let active=true;
		let marketInFlight=false;
		const controller=new AbortController();
		async function refreshMarkets(showLoading=false){
			if(marketInFlight||document.visibilityState==='hidden')return;
			marketInFlight=true;
			if(showLoading)setLoading(true);
			try{
				const marketResponse=await fetchWithTimeout('/api/market',{cache:'no-store',signal:controller.signal},8_000);
				if(!marketResponse.ok)throw new Error('Market data is temporarily unavailable.');
				const nextMarkets=await marketResponse.json() as Instrument[];
				if(!active)return;
				setMarkets(nextMarkets);setSelectedId(current=>current||nextMarkets[0]?.id||'');setError('');setConnection('polling');
			}catch(exception){if(active&&!controller.signal.aborted){setConnection('offline');setError(exception instanceof Error?exception.message:'Market data is temporarily unavailable.')}}
			finally{marketInFlight=false;if(active&&showLoading)setLoading(false)}
		}
		void refreshMarkets(true);
		void fetchWithTimeout('/api/market/activity',{cache:'no-store',signal:controller.signal},8_000)
			.then(async response=>{
				if(!response.ok)throw new Error('Market activity is temporarily unavailable.');
				const result=await response.json() as {activity:ActivityItem[]};
				if(active)setActivity(current=>mergeActivity(current,result.activity));
			})
			.catch(()=>{if(active&&!controller.signal.aborted)setActivity([])});
		const poll=window.setInterval(()=>{void refreshMarkets()},Math.max(MARKET_UI_REFRESH_INTERVAL_MS,30_000));
		return()=>{active=false;controller.abort();window.clearInterval(poll)};
	},[sessionStatus,isReal,retryCount]);

	return <><Nav/><main className="account-page market-page">
		<header className="account-heading"><div><span className="account-kicker">{translate('marketHeader')}</span><h1>{translate('marketTitle')}</h1><p>Market prices may be delayed and indicative. Final prices are confirmed when orders execute.</p></div><div className="market-heading-status"><span className={`status-pill ${isReal?'mode-real':isDemo?'mode-demo':''}`}>{isReal?translate('realAccount'):isDemo?translate('demoAccount'):'PUBLIC MARKET VIEW'}</span><span className={`market-connection is-${connection}`}><i/>{connection==='polling'?'Refreshing':connection==='connecting'?translate('connecting'):translate('offlineRefreshing')}</span></div></header>
		{error&&<div className="account-callout market-error" role="alert"><span>{error}</span><button type="button" className="text-link" disabled={loading} aria-busy={loading} onClick={()=>{setError('');setLoading(true);setRetryCount(value=>value+1)}}><RefreshCw size={14}/> {loading?translate('marketRefreshing'):translate('marketRetry')}</button></div>}
		<section className="account-panel card p-5"><div className="account-panel-title"><div><h2>{translate('marketOverview')}</h2><p className="account-panel-subtitle">{translate('enabledInstruments')}</p></div><span className="status-pill">{markets[0]?.marketStatus==='SIMULATED'?`S2 · ${isDemo?'DEMO':'INDICATIVE'}`:markets[0]?.marketStatus||translate('marketStatusUnavailable')}</span></div>
			{loading&&!markets.length?<div className="account-empty"><AureviaLoading variant="inline" label={translate('loadingCurrentInstruments')}/></div>:markets.length?<div className="market-instrument-grid">{markets.map(instrument=><button type="button" key={instrument.id} className={`market-instrument ${selected?.id===instrument.id?'is-selected':''}`} aria-pressed={selected?.id===instrument.id} onClick={()=>setSelectedId(instrument.id)}><span>{instrument.symbol}</span><b>{instrument.price===null?'—':Number(instrument.price).toLocaleString(undefined,{maximumFractionDigits:6})}</b><small>{instrument.name}</small><em>{instrument.dataMode==='UNAVAILABLE'?'Quote unavailable':instrument.isStale?'Delayed market quote':'External market quote'}</em></button>)}</div>:<div className="account-empty">{translate('noInstrumentsAvailable')}</div>}
		</section>
		{watchlistSyncError&&<p role="alert" className="account-panel card p-4 mt-4">{watchlistSyncError}</p>}
		{watchedMarkets.length>0&&<section className="account-panel card p-5 mt-4"><div className="account-panel-title"><div><h2>{translate('watchlistTitle')}</h2><p className="account-panel-subtitle">{translate('savedOnDevice')}</p></div></div><div className="market-instrument-grid">{watchedMarkets.map(instrument=><button type="button" key={instrument.id} className="market-instrument" onClick={()=>setSelectedId(instrument.id)}><span>{instrument.symbol}</span><b>{instrument.price===null?'—':Number(instrument.price).toLocaleString(undefined,{maximumFractionDigits:6})}</b><small>{instrument.name}</small></button>)}</div></section>}
		{(selected||loading)&&<section className="account-panel card p-5 mt-4"><div className="account-panel-title"><div><h2>{selected?.symbol||'BTC'} · Price chart</h2><p className="account-panel-subtitle">{chartHistory?.source||'External provider'} historical market data · {chartHistory?.isStale?'STALE · ':''}{selected?.lastUpdatedAt? <>{translate('chartUpdated')} <time dateTime={selected.lastUpdatedAt}>{new Date(selected.lastUpdatedAt).toLocaleString()}</time></>:'Market quote unavailable'}</p></div><div className="flex flex-wrap items-center gap-2">{selected&&<><b className="market-selected-price">{selected.price===null?'—':Number(selected.price).toLocaleString(undefined,{minimumFractionDigits:2,maximumFractionDigits:6})} {selected.quoteAsset}</b><button type="button" className="btn min-h-11 bg-white/5" aria-pressed={watchlistIds.includes(selected.id)} onClick={()=>toggleWatchlist(selected.id)}><Star size={15} aria-hidden="true"/>{watchlistIds.includes(selected.id)?translate('removeWatchlist'):translate('addWatchlist')}</button></>}</div></div>{chartAssetId&&chartHistory?<LivePriceChart assetId={chartAssetId} candles={chartHistory.candles} quote={chartQuote} timeframe={chartTimeframe} onTimeframeChange={setChartTimeframe} interval={chartHistory.interval} source={chartHistory.source} historyStale={chartHistory.isStale} loading={chartLoading} error={chartError}/>:<div className="investment-market-placeholder" role={chartError?'alert':'status'}>{chartError|| (chartLoading?'Loading market history…':chartAssetId?'Market history is unavailable.':'No matching market symbol.')}{chartError&&<button type="button" className="text-link" onClick={()=>setChartRetry(value=>value+1)}>Retry</button>}</div>}</section>}
		<section className="account-panel card p-5 mt-4"><div className="account-panel-title"><div><h2><Activity size={17} className="gold"/> {translate('marketActivityHeading')}</h2><p className="account-panel-subtitle">{translate('marketActivitySubtitle')}</p></div><Link className="text-link" href={isReal?'/wallet':'/trade'}>{isReal?translate('realAccountActivity'):translate('openDemoTrade')} <ArrowUpRight size={14}/></Link></div>
			{sortedActivity.length?<div className="market-activity-list">{sortedActivity.map(item=>{const timestamp=item.timestamp||item.createdAt||'';const symbol=item.instrument||item.symbol||translate('instrument');return <article className="market-activity-item" key={item.id}><span className={`market-side is-${item.side.toLowerCase()}`}>{item.side}</span><div className="market-activity-main"><b>{symbol}</b><span>{Number(item.quantity).toLocaleString()} @ {Number(item.price).toLocaleString(undefined,{maximumFractionDigits:6})}</span></div><span className={`status-pill ${item.accountMode==='DEMO'?'mode-demo':'mode-real'}`}>{item.accountMode==='DEMO'?translate('demoSimulated'):translate('real')}</span><span className="market-activity-status">{item.status.replaceAll('_',' ')}</span><time dateTime={timestamp} title={timestamp?new Date(timestamp).toLocaleString():undefined}>{timestamp?new Date(timestamp).toLocaleTimeString():''}</time></article>})}</div>:<div className="market-activity-empty"><Activity size={22}/><p>{loading?translate('loadingActivity'):isReal?'No real execution records are available for this account.':translate('noDemoExecutions')}</p></div>}
		</section>
		{isReal&&<p className="mt-4 text-xs leading-6 muted">{translate('realAccountExecutionNotice')}</p>}
	</main></>;
}