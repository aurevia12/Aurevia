'use client';

import Link from 'next/link';
import {useCallback,useEffect,useRef,useState,type FormEvent} from 'react';
import {useSession} from 'next-auth/react';
import {ArrowDownRight,ArrowUpRight,Clock3,ShieldCheck,TrendingUp} from 'lucide-react';
import Nav from '@/components/Nav';

type Day2Asset={
	id:string;ticker:string;name:string;type:string;currency:string;instrumentId:string|null;
	displaySymbol:string;takerFee:string|null;settlementCurrency:string;available:boolean;
};
type Day2Position={
	id:string;symbol:string;quantity:string;entryPrice:string;entryFeesRemaining:string;
	markPrice:string|null;markTimestamp:string|null;marketValue:string|null;estimatedExitFee?:string;
	unrealizedPnl:string|null;realizedPnl:string;dataSource:string;status:string;
};
type Day2Order={
	id:string;symbol:string;side:string;status:string;quantity:string;fillPrice:string;fee:string;
	allocatedEntryFees:string;realizedPnl:string;percentageReturn:string|null;
	candleOpenedAt:string;historicalAt:string;dataSource:string;createdAt:string;sessionId:string;
};
type Day2Snapshot={
	mode:'Day2';serverTime:string;
	session:{
		id:string;status:string;historicalStartAt:string;historicalEndAt:string;replayAt:string;
		replayStartedAt:string|null;elapsedSeconds:number;elapsedMinutes:number;
		durationSeconds:number;progressPercent:number;
	};
	account:{
		currency:string;startingBalance:string;cashBalance:string;marketValue:string|null;
		totalEquity:string|null;realizedPnl:string;unrealizedPnl:string|null;
	};
	assets:Day2Asset[];positions:Day2Position[];orders:Day2Order[];
};
type Day2AssetData={
	symbol:string;status:'AVAILABLE'|'UNAVAILABLE';reason?:string;source?:string;
	firstCandleAt?:string;lastCandleAt?:string;retrievedAt?:string;
	candleCount?:number;gapCount?:number;historicalStartAt?:string;historicalEndAt?:string;
};

function money(value:string|null|undefined,currency='USD'){
	if(value===null||value===undefined)return 'Unavailable';
	const amount=Number(value);
	if(!Number.isFinite(amount))return 'Unavailable';
	return new Intl.NumberFormat(undefined,{style:'currency',currency,maximumFractionDigits:2}).format(amount);
}

function quantity(value:string){
	const amount=Number(value);
	return Number.isFinite(amount)?amount.toLocaleString(undefined,{maximumFractionDigits:8}):value;
}

function timestamp(value?:string|null){
	if(!value)return 'Unavailable';
	const parsed=Date.parse(value);
	return Number.isFinite(parsed)?new Date(parsed).toLocaleString():'Unavailable';
}

function assetDataMessage(data:Day2AssetData|null){
	if(!data)return 'Requesting eligible historical candles…';
	if(data.status==='AVAILABLE')return `${data.source} · ${data.candleCount?.toLocaleString()} completed 1-minute candles`;
	if(data.reason==='UNSUPPORTED_SETTLEMENT_CURRENCY')return 'This instrument is not USD-settled and is not enabled for Day2.';
	if(data.reason==='INSTRUMENT_UNAVAILABLE')return 'This instrument is visible in the market catalogue but is not enabled for trading.';
	if(data.reason==='HISTORY_UNAVAILABLE')return 'No eligible historical candle dataset is available. Orders are disabled until provider data is available.';
	return 'Historical candles are unavailable from the configured providers. No prices are fabricated.';
}

export default function Day2TradingExperience(){
	const {status:sessionStatus}=useSession();
	const [snapshot,setSnapshot]=useState<Day2Snapshot|null>(null);
	const [loading,setLoading]=useState(true);
	const [error,setError]=useState('');
	const [selectedSymbol,setSelectedSymbol]=useState('BTC');
	const [selectedData,setSelectedData]=useState<Day2AssetData|null>(null);
	const [dataLoading,setDataLoading]=useState(false);
	const [side,setSide]=useState<'BUY'|'SELL'>('BUY');
	const [orderQuantity,setOrderQuantity]=useState('');
	const [placing,setPlacing]=useState(false);
	const [orderMessage,setOrderMessage]=useState<{kind:'error'|'success';text:string}|null>(null);
	const idempotencyKey=useRef<string|null>(null);
	const syncedClock=useRef<{replayAt:number;endAt:number;monotonicAt:number}|null>(null);
	const [replayAt,setReplayAt]=useState<Date|null>(null);

	const loadSnapshot=useCallback(async(signal?:AbortSignal,symbol?:string)=>{
		const query=symbol?`?symbol=${encodeURIComponent(symbol)}`:'';
		const response=await fetch(`/api/day2${query}`,{cache:'no-store',signal});
		const result=await response.json() as Day2Snapshot&{error?:string;selectedAssetData?:Day2AssetData};
		if(!response.ok)throw new Error(result.error||'Day2 data is temporarily unavailable.');
		if(symbol){
			setSelectedData(result.selectedAssetData??null);
			setSnapshot(current=>current?{
				...current,session:result.session,account:result.account,positions:result.positions,orders:result.orders,
			}:result);
		}else{
			setSnapshot(result);
		}
		syncedClock.current={
			replayAt:Date.parse(result.session.replayAt),
			endAt:Date.parse(result.session.historicalEndAt),
			monotonicAt:performance.now(),
		};
		setReplayAt(new Date(result.session.replayAt));
		return result;
	},[]);

	useEffect(()=>{
		if(sessionStatus!=='authenticated')return;
		let active=true;
		const controller=new AbortController();
		const refresh=async()=>{
			try{
				await loadSnapshot(controller.signal);
				if(active)setError('');
			}catch(exception){
				if(active&&!controller.signal.aborted)setError(exception instanceof Error?exception.message:'Day2 data is unavailable.');
			}finally{
				if(active)setLoading(false);
			}
		};
		void refresh();
		const timer=window.setInterval(()=>void refresh(),5_000);
		return()=>{
			active=false;
			controller.abort();
			window.clearInterval(timer);
		};
	},[loadSnapshot,sessionStatus]);

	useEffect(()=>{
		if(sessionStatus!=='authenticated'||!selectedSymbol)return;
		let active=true;
		const controller=new AbortController();
		setDataLoading(true);
		setSelectedData(null);
		void loadSnapshot(controller.signal,selectedSymbol).catch(exception=>{
			if(active&&!controller.signal.aborted){
				setSelectedData({symbol:selectedSymbol,status:'UNAVAILABLE',reason:'PROVIDER_UNAVAILABLE'});
				setError(exception instanceof Error?exception.message:'Unable to check historical data.');
			}
		}).finally(()=>{if(active)setDataLoading(false)});
		return()=>{active=false;controller.abort()};
	},[loadSnapshot,selectedSymbol,sessionStatus]);

	useEffect(()=>{
		const timer=window.setInterval(()=>{
			const current=syncedClock.current;
			if(!current)return;
			const elapsedSeconds=Math.floor((performance.now()-current.monotonicAt)/1_000);
			setReplayAt(new Date(Math.min(current.endAt,current.replayAt+elapsedSeconds*60_000)));
		},1_000);
		return()=>window.clearInterval(timer);
	},[]);

	const selected=snapshot?.assets.find(asset=>asset.id===selectedSymbol);
	const isComplete=!!snapshot&&snapshot.session.status==='COMPLETED';
	const progress=snapshot&&replayAt
		?Math.min(100,Math.max(0,(replayAt.getTime()-Date.parse(snapshot.session.historicalStartAt))/
			(Date.parse(snapshot.session.historicalEndAt)-Date.parse(snapshot.session.historicalStartAt))*100))
		:0;
	const position=snapshot?.positions.find(item=>item.symbol===selected?.displaySymbol);
	const quantityValue=Number(orderQuantity);
	const datasetReady=selectedData?.status==='AVAILABLE'&&!!selected?.instrumentId;

	async function placeOrder(event:FormEvent<HTMLFormElement>){
		event.preventDefault();
		if(!selected?.instrumentId||!datasetReady||placing||!Number.isFinite(quantityValue)||quantityValue<=0)return;
		setPlacing(true);
		setOrderMessage(null);
		idempotencyKey.current??=crypto.randomUUID();
		try{
			const response=await fetch('/api/day2',{
				method:'POST',
				headers:{'content-type':'application/json','Idempotency-Key':idempotencyKey.current},
				body:JSON.stringify({instrumentId:selected.instrumentId,side,quantity:orderQuantity}),
			});
			const result=await response.json() as {error?:string};
			if(!response.ok)throw new Error(result.error||'Day2 order was not placed.');
			idempotencyKey.current=null;
			setOrderQuantity('');
			setOrderMessage({kind:'success',text:`Day2 ${side} order filled from the completed historical candle.`});
			await loadSnapshot();
			await loadSnapshot(undefined,selectedSymbol);
		}catch(exception){
			setOrderMessage({
				kind:'error',
				text:exception instanceof Error?exception.message:'Unable to confirm this Day2 order. Retry safely; the request key is unchanged.',
			});
		}finally{
			setPlacing(false);
		}
	}

	return <div data-section="day2">
		<Nav/>
		<main className="account-page mx-auto w-full max-w-[1440px] px-4 py-6 md:px-8">
			<header className="account-heading mb-5">
				<div><span className="account-kicker">HISTORICAL MARKET-DATA REPLAY</span><h1>Day2</h1></div>
				<span className="status-pill mode-demo">Day2 · INTERNAL</span>
			</header>

			<section className="card mb-5 p-5" aria-label="Day2 replay progress">
				<div className="flex flex-wrap items-start justify-between gap-4">
					<div><div className="flex items-center gap-2"><Clock3 size={18}/><h2 className="text-lg font-semibold">Shared replay clock</h2></div>
						<p className="mt-1 text-sm muted">One historical minute advances per real second. Every user shares this session timeline.</p>
					</div>
					<span className="status-pill">{isComplete?'COMPLETED':'RUNNING'}</span>
				</div>
				<div className="mt-4 h-2 overflow-hidden rounded-full bg-white/10" role="progressbar" aria-label="Day2 replay progress" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(progress)}>
					<div className="h-full rounded-full bg-gold transition-[width]" style={{width:`${progress}%`}}/>
				</div>
				<div className="mt-3 grid gap-3 text-sm sm:grid-cols-3">
					<p><span className="muted">Progress</span><br/><b>{snapshot?.session.elapsedMinutes??0} / 2,880 historical minutes · {progress.toFixed(1)}%</b></p>
					<p><span className="muted">Replay timestamp</span><br/><b>{replayAt?.toLocaleString()??'Loading…'}</b></p>
					<p><span className="muted">48-hour window</span><br/><b>{timestamp(snapshot?.session.historicalStartAt)} — {timestamp(snapshot?.session.historicalEndAt)}</b></p>
				</div>
			</section>

			{error&&<div className="trade-message is-error mb-4" role="alert">{error}</div>}
			{loading&&!snapshot?<div className="account-empty" role="status">Loading the shared Day2 session…</div>:snapshot&&<>
				<section className="grid gap-3 sm:grid-cols-2 xl:grid-cols-5" aria-label="Day2 virtual portfolio">
					{[
						['Virtual cash',money(snapshot.account.cashBalance)],
						['Open position value',money(snapshot.account.marketValue)],
						['Virtual account equity',money(snapshot.account.totalEquity)],
						['Realized P&L',money(snapshot.account.realizedPnl)],
						['Unrealized P&L',money(snapshot.account.unrealizedPnl)],
					].map(([label,value])=><article key={label} className="card p-4"><span className="muted text-xs">{label}</span><p className="mt-2 text-lg font-semibold">{value}</p></article>)}
				</section>

				<div className="mt-5 grid items-start gap-5 xl:grid-cols-[minmax(0,1.3fr)_minmax(320px,.7fr)]">
					<section className="card p-5">
						<div className="account-panel-title"><div><h2>Supported markets</h2><p className="account-panel-subtitle">Catalogue visibility does not imply executable historical data.</p></div><TrendingUp size={18}/></div>
						<div className="mt-4 grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
							{snapshot.assets.map(asset=><button
								key={asset.id} type="button" onClick={()=>setSelectedSymbol(asset.id)}
								className={`rounded-xl border p-3 text-left transition ${selectedSymbol===asset.id?'border-gold bg-gold/10':'border-white/10 bg-white/[.025] hover:border-white/30'}`}
								aria-pressed={selectedSymbol===asset.id}
							>
								<span className="flex items-center justify-between gap-2"><b>{asset.displaySymbol}</b><span className="text-xs muted">{asset.type}</span></span>
								<span className="mt-1 block truncate text-xs muted">{asset.name}</span>
								<span className="mt-2 block text-xs">{asset.available?'Instrument enabled · history not verified':'Catalogue only · instrument unavailable'}</span>
							</button>)}
						</div>
						<div className="mt-5 rounded-xl border border-white/10 bg-white/[.025] p-4">
							<h3 className="font-semibold">{selected?.name??'Select an instrument'}</h3>
							<p className="mt-1 text-sm muted" role="status">{dataLoading?'Checking historical data…':assetDataMessage(selectedData)}</p>
							{selectedData?.status==='AVAILABLE'&&<div className="mt-3 grid gap-2 text-xs sm:grid-cols-2">
								<p><span className="muted">Source</span><br/><b>{selectedData.source}</b></p>
								<p><span className="muted">Retrieved</span><br/><b>{timestamp(selectedData.retrievedAt)}</b></p>
								<p><span className="muted">First provider candle</span><br/><b>{timestamp(selectedData.firstCandleAt)}</b></p>
								<p><span className="muted">Last provider candle</span><br/><b>{timestamp(selectedData.lastCandleAt)}</b></p>
								<p><span className="muted">Window</span><br/><b>{timestamp(selectedData.historicalStartAt)} — {timestamp(selectedData.historicalEndAt)}</b></p>
								<p><span className="muted">Unrecorded 1-minute slots</span><br/><b>{selectedData.gapCount?.toLocaleString()??0}</b></p>
							</div>}
							{selectedData?.status==='UNAVAILABLE'&&<p className="mt-2 text-xs muted">The asset remains visible; Day2 will not fill orders without a valid dataset and the exact completed candle required at execution time.</p>}
						</div>
					</section>

					<section className="card p-5">
						<div className="account-panel-title"><div><h2>Day2 market order</h2><p className="account-panel-subtitle">Long-only BUY and SELL · internal virtual balance</p></div><ShieldCheck size={18}/></div>
						<form className="mt-4 space-y-3" onSubmit={placeOrder}>
							<div className="grid grid-cols-2 gap-2" role="group" aria-label="Order side">
								<button type="button" className={`btn ${side==='BUY'?'bg-profit text-black':'bg-white/5'}`} aria-pressed={side==='BUY'} onClick={()=>setSide('BUY')}><ArrowUpRight size={15}/> Buy</button>
								<button type="button" className={`btn ${side==='SELL'?'bg-loss text-white':'bg-white/5'}`} aria-pressed={side==='SELL'} onClick={()=>setSide('SELL')}><ArrowDownRight size={15}/> Sell</button>
							</div>
							<label className="account-label">Quantity ({selected?.id??'asset'})<input className="input" type="number" min="0.0000000001" step="any" value={orderQuantity} onChange={event=>setOrderQuantity(event.target.value)} required/></label>
							{side==='SELL'&&position&&<p className="text-xs muted">Open Day2 position: {quantity(position.quantity)} · Entry {money(position.entryPrice)}.</p>}
							<button className="btn w-full bg-gold text-black disabled:opacity-50" type="submit" disabled={!datasetReady||!selected?.instrumentId||!orderQuantity||placing||isComplete||(side==='SELL'&&!position)}>
								{placing?'Submitting…':`Place Day2 ${side} market order`}
							</button>
							{orderMessage&&<p className={orderMessage.kind==='error'?'text-sm text-loss':'text-sm text-profit'} role={orderMessage.kind==='error'?'alert':'status'}>{orderMessage.text}</p>}
						</form>
						<div className="mt-4 space-y-2 border-t border-white/10 pt-4 text-xs muted">
							<p>Orders execute at the close of the most recently completed eligible 1-minute candle. Missing execution-minute candles block the order; future candles are never used.</p>
							<p>Historical OHLC candles are not live bid/ask quotes. No spread or slippage is invented; the stored instrument taker fee is applied.</p>
							<p>Day2 balances and profits are separate from DEMO/REAL wallets, are internal only, and are not withdrawable.</p>
							{selectedData?.status==='AVAILABLE'&&<p>Fee schedule: {(Number(selected?.takerFee??0)*100).toFixed(4)}% · Source: {selectedData.source}.</p>}
						</div>
					</section>
				</div>

				<section className="card mt-5 p-5">
					<div className="account-panel-title"><div><h2>Open Day2 positions</h2><p className="account-panel-subtitle">Marks and P&L use the same immutable dataset as fills.</p></div><span className="status-pill">{snapshot.positions.length} open</span></div>
					{snapshot.positions.length?<div className="account-table-wrap mt-3"><table className="account-table"><thead><tr><th>Instrument</th><th>Quantity</th><th>Entry</th><th>Latest eligible mark</th><th>Unrealized P&L</th><th>Source / historical time</th></tr></thead><tbody>
						{snapshot.positions.map(item=><tr key={item.id}><td>{item.symbol}</td><td>{quantity(item.quantity)}</td><td>{money(item.entryPrice)}</td><td>{money(item.markPrice)}</td><td className={Number(item.unrealizedPnl)>=0?'text-profit':'text-loss'}>{money(item.unrealizedPnl)}</td><td>{item.dataSource}<small className="block muted">{timestamp(item.markTimestamp)}</small></td></tr>)}
					</tbody></table></div>:<p className="account-empty mt-3">No open Day2 positions.</p>}
				</section>

				<section className="card mt-5 p-5">
					<div className="account-panel-title"><div><h2>Day2 trade history</h2><p className="account-panel-subtitle">Historical execution timestamps, fees and realized returns.</p></div><span className="status-pill">{snapshot.orders.length} records</span></div>
					{snapshot.orders.length?<div className="account-table-wrap mt-3"><table className="account-table"><thead><tr><th>Instrument / side</th><th>Quantity</th><th>Entry / exit</th><th>Fees</th><th>Realized P&L</th><th>Historical execution</th></tr></thead><tbody>
						{snapshot.orders.map(order=><tr key={order.id}><td>{order.symbol}<small className="block muted">{order.side} · {order.status}</small></td><td>{quantity(order.quantity)}</td><td>{money(order.fillPrice)}</td><td>{money(order.fee)}<small className="block muted">Entry fees allocated {money(order.allocatedEntryFees)}</small></td><td className={Number(order.realizedPnl)>=0?'text-profit':'text-loss'}>{money(order.realizedPnl)}<small className="block muted">{order.percentageReturn===null?'—':`${Number(order.percentageReturn).toFixed(2)}%`}</small></td><td>{timestamp(order.historicalAt)}<small className="block muted">Candle opened {timestamp(order.candleOpenedAt)} · {order.dataSource}</small></td></tr>)}
					</tbody></table></div>:<p className="account-empty mt-3">No Day2 orders have been filled.</p>}
				</section>
			</>}
			<footer className="mt-5 flex flex-wrap gap-4 text-sm">
				<Link className="text-link" href="/trade">Existing DEMO / REAL trading</Link>
				<Link className="text-link" href="/markets">Market catalogue</Link>
			</footer>
		</main>
	</div>;
}
