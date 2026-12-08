'use client';

import {useEffect,useMemo,useRef,useState,type FormEvent} from 'react';
import {useSession} from 'next-auth/react';
import {
	CandlestickSeries,ColorType,CrosshairMode,HistogramSeries,LineSeries,LineStyle,createChart,
	type IChartApi,type IPriceLine,type ISeriesApi,type UTCTimestamp,
} from 'lightweight-charts';
import {CHART_TIMEFRAMES,TIMEFRAMES,isExternalMarketDataSource,type MarketCandle,type MarketQuote,type TimeframeId} from '@/lib/live-market';
import {chartIntervalSeconds,chartPricePrecision,initialChartLogicalRange,normalizeChartCandles,updateChartCandle,type ChartCandle} from '@/lib/chart-candles';
import {readChartTheme} from '@/lib/chart-theme';
import {getOrCreateDeviceId,readWorkspaceState,workspaceStorageKey,writeWorkspaceState} from '@/lib/workspace-persistence';
import './live-price-chart.css';

type CandleSeries=ISeriesApi<'Candlestick'>;
type LineSeriesApi=ISeriesApi<'Line'>;
type IndicatorValue={time:number;value:number};

export default function LivePriceChart({candles,quote,timeframe,interval,loading,error,source,historyStale=false,assetId,quoteOnly=false,restoreSavedTimeframe=false,onTimeframeChange,onBuy,onSell,onRetry}:{candles:MarketCandle[];quote?:MarketQuote;timeframe:TimeframeId;interval?:string;loading:boolean;error:string;source?:string;historyStale?:boolean;assetId?:string;quoteOnly?:boolean;restoreSavedTimeframe?:boolean;onTimeframeChange:(timeframe:TimeframeId)=>void;onBuy?:()=>void;onSell?:()=>void;onRetry?:()=>void}){
	const {data:session}=useSession();
	const userId=session?.user?.id;
	const wrap=useRef<HTMLDivElement>(null);
	const host=useRef<HTMLDivElement>(null);
	const chartRef=useRef<IChartApi|null>(null);
	const candleSeries=useRef<CandleSeries|null>(null);
	const volumeSeries=useRef<ISeriesApi<'Histogram'>|null>(null);
	const fastAverageSeries=useRef<LineSeriesApi|null>(null);
	const slowAverageSeries=useRef<LineSeriesApi|null>(null);
	const currentPriceLine=useRef<IPriceLine|null>(null);
	const currentTimeframe=useRef(timeframe);
	const drawingMode=useRef(false);
	const drawings=useRef<IPriceLine[]>([]);
	const previousAlertPrice=useRef<number|undefined>(undefined);
	const replayTimer=useRef<number|undefined>(undefined);
	const fullscreenFallback=useRef(false);
	const hasFit=useRef(false);
	const candlesRef=useRef<ChartCandle[]>([]);
	const renderedCandlesRef=useRef<ChartCandle[]>([]);
	const autoFollowRef=useRef(true);
	const restoredWorkspaceUser=useRef('');
	const pendingWorkspaceTimeframe=useRef<TimeframeId|null>(null);
	const workspaceKeyRef=useRef('');
	const restoredViewKey=useRef('');
	const viewSaveTimer=useRef<number|undefined>(undefined);
	const pricePrecisionRef=useRef(2);
	const [workspaceKey,setWorkspaceKey]=useState('');
	const [workspaceReady,setWorkspaceReady]=useState(false);
	const [showAverages,setShowAverages]=useState(false);
	const [showRsi,setShowRsi]=useState(false);
	const [showMacd,setShowMacd]=useState(false);
	const [showVolume,setShowVolume]=useState(true);
	const [autoFollow,setAutoFollow]=useState(true);
	const [isFullscreen,setIsFullscreen]=useState(false);
	const [fullscreenError,setFullscreenError]=useState('');
	const [drawingEnabled,setDrawingEnabled]=useState(false);
	const [drawingCount,setDrawingCount]=useState(0);
	const [settingsOpen,setSettingsOpen]=useState(false);
	const [alertOpen,setAlertOpen]=useState(false);
	const [alertInput,setAlertInput]=useState('');
	const [priceAlert,setPriceAlert]=useState<number|null>(null);
	const [alertMessage,setAlertMessage]=useState('');
	const [replayOpen,setReplayOpen]=useState(false);
	const [replayPosition,setReplayPosition]=useState(0);
	const [replayPlaying,setReplayPlaying]=useState(false);
	const [hovered,setHovered]=useState<ChartCandle|null>(null);
	const [currentCandle,setCurrentCandle]=useState<ChartCandle|null>(null);
	const [now,setNow]=useState<number|null>(null);

	useEffect(()=>{
		if(!userId){
			restoredWorkspaceUser.current='';
			pendingWorkspaceTimeframe.current=null;
			workspaceKeyRef.current='';
			restoredViewKey.current='';
			setWorkspaceKey('');
			setWorkspaceReady(true);
			return;
		}
		if(restoredWorkspaceUser.current===userId)return;
		restoredWorkspaceUser.current=userId;
		setWorkspaceReady(false);
		pendingWorkspaceTimeframe.current=null;
		try{
			const key=workspaceStorageKey(getOrCreateDeviceId(),userId);
			const saved=readWorkspaceState(localStorage,key);
			workspaceKeyRef.current=key;
			setWorkspaceKey(key);
			if(restoreSavedTimeframe&&saved?.timeframe&&saved.timeframe!==timeframe){
				pendingWorkspaceTimeframe.current=saved.timeframe;
				onTimeframeChange(saved.timeframe);
			}
			if(saved?.chartDisplay){
				setShowAverages(saved.chartDisplay.movingAverages);
				setShowRsi(saved.chartDisplay.rsi);
				setShowMacd(saved.chartDisplay.macd);
				setShowVolume(saved.chartDisplay.volume);
				setAutoFollow(saved.chartDisplay.autoFollow);
				autoFollowRef.current=saved.chartDisplay.autoFollow;
			}
		}catch(error){
			console.warn('Chart timeframe preference could not be restored.',error instanceof Error?error.name:'UnknownError');
		}finally{
			setWorkspaceReady(true);
		}
	},[onTimeframeChange,restoreSavedTimeframe,timeframe,userId]);

	useEffect(()=>{
		if(!workspaceReady||!workspaceKey)return;
		if(pendingWorkspaceTimeframe.current){
			if(timeframe!==pendingWorkspaceTimeframe.current)return;
			pendingWorkspaceTimeframe.current=null;
		}
		try{
			const saved=readWorkspaceState(localStorage,workspaceKey);
			writeWorkspaceState(localStorage,workspaceKey,{...saved,timeframe});
		}catch(error){
			console.warn('Chart timeframe preference could not be saved.',error instanceof Error?error.name:'UnknownError');
		}
	},[timeframe,workspaceKey,workspaceReady]);

	useEffect(()=>{
		if(!workspaceReady||!workspaceKey)return;
		try{
			const saved=readWorkspaceState(localStorage,workspaceKey);
			writeWorkspaceState(localStorage,workspaceKey,{...saved,chartDisplay:{
				movingAverages:showAverages,rsi:showRsi,macd:showMacd,volume:showVolume,autoFollow,
			}});
		}catch(error){
			console.warn('Chart display preferences could not be saved.',error instanceof Error?error.name:'UnknownError');
		}
	},[autoFollow,showAverages,showMacd,showRsi,showVolume,workspaceKey,workspaceReady]);

	const providerHistory=!!source&&isExternalMarketDataSource(source);
	const internalDemoQuote=source==='Aurevia Internal'&&quote?.source===source;
	const chartHistoryAvailable=providerHistory;
	const displayCandles=useMemo(()=>chartHistoryAvailable?normalizeChartCandles(candles):[],[candles,chartHistoryAvailable]);
	const pricePrecision=useMemo(()=>chartPricePrecision(displayCandles,quote?.asset.type,quote?.price),[displayCandles,quote?.asset.type,quote?.price]);
	const activeInterval=interval||TIMEFRAMES.find(item=>item.id===timeframe)?.interval||'1m';
	const candleIntervalSeconds=chartIntervalSeconds(activeInterval);
	const quoteTimestamp=quote?Date.parse(quote.updatedAt):NaN;
	const quoteAge=now===null?Infinity:now-quoteTimestamp;
	const quoteIsUsable=!!quote&&(providerHistory||internalDemoQuote)&&quote.source===source&&(!assetId||quote.asset.id===assetId)&&
		Number.isFinite(quoteTimestamp)&&Number.isFinite(quote.price)&&quote.price>0&&quoteAge<=24*60*60_000&&quoteAge>=-5_000;
	const quoteIsCurrent=quoteIsUsable&&!quote?.isStale&&quoteAge<=(internalDemoQuote?30_000:60_000);
	const quotePrice=(chartHistoryAvailable||internalDemoQuote)&&quoteIsUsable?quote?.price:undefined;
	const rsiValues=useMemo(()=>calculateRsi(displayCandles),[displayCandles]);
	const macdValues=useMemo(()=>calculateMacd(displayCandles),[displayCandles]);

	useEffect(()=>{
		const refreshNow=()=>setNow(Date.now());
		refreshNow();
		const timer=window.setInterval(refreshNow,15_000);
		return()=>window.clearInterval(timer);
	},[]);

	useEffect(()=>{
		if(priceAlert===null||quotePrice===undefined){
			previousAlertPrice.current=quotePrice;
			return;
		}
		const previous=previousAlertPrice.current;
		previousAlertPrice.current=quotePrice;
		if(previous!==undefined&&((previous<priceAlert&&quotePrice>=priceAlert)||(previous>priceAlert&&quotePrice<=priceAlert))){
			setAlertMessage(`Price crossed ${formatChartPrice(priceAlert,pricePrecision)}. This alert is active only while this chart is open.`);
			setPriceAlert(null);
		}
	},[priceAlert,pricePrecision,quotePrice]);

	useEffect(()=>{
		if(!replayPlaying)return;
		replayTimer.current=window.setInterval(()=>{
			setReplayPosition(current=>{
				if(current>=displayCandles.length-1){
					setReplayPlaying(false);
					return current;
				}
				return current+1;
			});
		},750);
		return()=>window.clearInterval(replayTimer.current);
	},[displayCandles.length,replayPlaying]);

	useEffect(()=>{
		if(!replayOpen||displayCandles.length<2)return;
		const end=Math.min(Math.max(1,replayPosition),displayCandles.length-1);
		chartRef.current?.timeScale().setVisibleLogicalRange({from:Math.max(0,end-60),to:end});
	},[displayCandles.length,replayOpen,replayPosition]);

	useEffect(()=>{
		if(!host.current)return;
		const palette=readChartTheme();
		const chart=createChart(host.current,{
			autoSize:true,
			layout:{background:{type:ColorType.Solid,color:'transparent'},textColor:palette.label,fontFamily:'Avenir Next, Segoe UI, sans-serif',fontSize:12},
			grid:{vertLines:{color:palette.grid,style:LineStyle.Solid},horzLines:{color:palette.grid,style:LineStyle.Solid}},
			crosshair:{mode:CrosshairMode.Normal,vertLine:{color:palette.accent,width:1,style:LineStyle.Dashed,labelBackgroundColor:palette.accent},horzLine:{color:palette.accent,width:1,style:LineStyle.Dashed,labelBackgroundColor:palette.accent}},
			rightPriceScale:{borderColor:palette.border,minimumWidth:76,alignLabels:true,scaleMargins:{top:.1,bottom:.22}},
			timeScale:{borderColor:palette.border,timeVisible:true,secondsVisible:false,rightOffset:6,barSpacing:8,minBarSpacing:4,maxBarSpacing:14,lockVisibleTimeRangeOnResize:true},
			handleScroll:{mouseWheel:true,pressedMouseMove:true,horzTouchDrag:true,vertTouchDrag:false},
			handleScale:{mouseWheel:true,pinch:true,axisPressedMouseMove:{time:true,price:true}},
			localization:{priceFormatter:(value:number)=>formatChartPrice(value,pricePrecisionRef.current)},
		});
		const initialSeries=createCandleSeries(chart,palette);
		const volume=chart.addSeries(HistogramSeries,{priceFormat:{type:'volume'},priceScaleId:'volume',lastValueVisible:false,priceLineVisible:false});
		chart.priceScale('volume').applyOptions({scaleMargins:{top:.82,bottom:0},visible:false});
		chartRef.current=chart;
		candleSeries.current=initialSeries;
		volumeSeries.current=volume;
		const crosshairHandler=(param:Parameters<typeof chart.subscribeCrosshairMove>[0] extends (arg:infer T)=>void?T:never)=>{
			if(!param.time){setHovered(null);return}
			const time=Number(param.time);
			setHovered(candlesRef.current.find(candle=>candle.time===time)??null);
		};
		chart.subscribeCrosshairMove(crosshairHandler);
		const clickHandler:Parameters<typeof chart.subscribeClick>[0]=param=>{
			if(!drawingMode.current||!param.point||!candleSeries.current)return;
			const price=candleSeries.current.coordinateToPrice(param.point.y);
			if(price===null)return;
			const line=candleSeries.current.createPriceLine({
				price,color:readChartTheme().accent,lineWidth:1,lineStyle:LineStyle.Dashed,
				axisLabelVisible:true,title:'DRAWING',
			});
			drawings.current.push(line);
			setDrawingCount(drawings.current.length);
			drawingMode.current=false;
			setDrawingEnabled(false);
		};
		chart.subscribeClick(clickHandler);
		const onVisibleRangeChange:Parameters<ReturnType<IChartApi['timeScale']>['subscribeVisibleLogicalRangeChange']>[0]=range=>{
			if(!range)return;
			const nearLatest=range.to>=candlesRef.current.length-2;
			if(nearLatest!==autoFollowRef.current){
				autoFollowRef.current=nearLatest;
				setAutoFollow(nearLatest);
			}
		};
		const onVisibleTimeRangeChange:Parameters<ReturnType<IChartApi['timeScale']>['subscribeVisibleTimeRangeChange']>[0]=range=>{
			const key=workspaceKeyRef.current;
			if(!range||!key||typeof range.from!=='number'||typeof range.to!=='number'||range.from>=range.to)return;
			window.clearTimeout(viewSaveTimer.current);
			viewSaveTimer.current=window.setTimeout(()=>{
				try{
					const saved=readWorkspaceState(localStorage,key);
					writeWorkspaceState(localStorage,key,{...saved,chartView:{timeframe:currentTimeframe.current,from:range.from as number,to:range.to as number}});
				}catch(error){
					console.warn('Chart view range could not be saved.',error instanceof Error?error.name:'UnknownError');
				}
			},350);
		};
		chart.timeScale().subscribeVisibleLogicalRangeChange(onVisibleRangeChange);
		chart.timeScale().subscribeVisibleTimeRangeChange(onVisibleTimeRangeChange);
		const updateTheme=()=>{
			const next=readChartTheme();
			chart.applyOptions({
				layout:{textColor:next.label},
				grid:{vertLines:{color:next.grid},horzLines:{color:next.grid}},
				crosshair:{vertLine:{color:next.accent,labelBackgroundColor:next.accent},horzLine:{color:next.accent,labelBackgroundColor:next.accent}},
				rightPriceScale:{borderColor:next.border},
				timeScale:{borderColor:next.border},
			});
			candleSeries.current?.applyOptions(candleSeriesThemeOptions(next));
			volume.setData(volumeData(candlesRef.current,next));
		};
		window.addEventListener('aurevia-theme-change',updateTheme);
		const observer=new ResizeObserver(entries=>{
			const width=entries[0]?.contentRect.width;
			const height=entries[0]?.contentRect.height;
			if(width&&height){
				chart.applyOptions({width,height,layout:{fontSize:width<420?10:12},rightPriceScale:{minimumWidth:width<420?70:76}});
				if(!hasFit.current&&candlesRef.current.length){
					const range=initialChartLogicalRange(candlesRef.current.length,width);
					if(range){
						chart.timeScale().setVisibleLogicalRange(range);
						hasFit.current=true;
					}
				}
			}
		});
		observer.observe(host.current);
		return()=>{
			observer.disconnect();
			window.removeEventListener('aurevia-theme-change',updateTheme);
			chart.unsubscribeCrosshairMove(crosshairHandler);
			chart.unsubscribeClick(clickHandler);
			chart.timeScale().unsubscribeVisibleLogicalRangeChange(onVisibleRangeChange);
			chart.timeScale().unsubscribeVisibleTimeRangeChange(onVisibleTimeRangeChange);
			window.clearTimeout(viewSaveTimer.current);
			chart.remove();
			chartRef.current=null;
			candleSeries.current=null;
			volumeSeries.current=null;
			fastAverageSeries.current=null;
			slowAverageSeries.current=null;
			currentPriceLine.current=null;
			drawings.current=[];
			renderedCandlesRef.current=[];
			window.clearInterval(replayTimer.current);
		};
	},[]);

	useEffect(()=>{
		pricePrecisionRef.current=pricePrecision;
		const chart=chartRef.current;
		const series=candleSeries.current;
		const priceFormat={type:'price' as const,precision:pricePrecision,minMove:10**-pricePrecision};
		series?.applyOptions({priceFormat});
		chart?.applyOptions({localization:{priceFormatter:(value:number)=>formatChartPrice(value,pricePrecision)}});
	},[pricePrecision]);

	useEffect(()=>{
		if(!chartRef.current||!candleSeries.current||!volumeSeries.current)return;
		syncCandleSeries(candleSeries.current,volumeSeries.current,renderedCandlesRef.current,displayCandles,readChartTheme());
		renderedCandlesRef.current=displayCandles;
		candlesRef.current=displayCandles;
		volumeSeries.current.applyOptions({visible:showVolume});
		setCurrentCandle(displayCandles[displayCandles.length-1]??null);
		if(!displayCandles.length){
			hasFit.current=false;
			currentTimeframe.current=timeframe;
			return;
		}
		if(!hasFit.current||currentTimeframe.current!==timeframe){
			const width=host.current?.clientWidth??0;
			const range=initialChartLogicalRange(displayCandles.length,width);
			if(range){
				chartRef.current.timeScale().setVisibleLogicalRange(range);
				hasFit.current=true;
				currentTimeframe.current=timeframe;
			}else if(displayCandles.length===1&&width>0){
				chartRef.current.timeScale().fitContent();
			}
		}else if(autoFollowRef.current){
			chartRef.current.timeScale().scrollToRealTime();
		}
	},[displayCandles,timeframe,loading,error,showVolume]);

	useEffect(()=>{
		if(!workspaceReady||!workspaceKey||!displayCandles.length||!chartRef.current)return;
		const restoreKey=`${workspaceKey}:${timeframe}`;
		if(restoredViewKey.current===restoreKey)return;
		restoredViewKey.current=restoreKey;
		try{
			const saved=readWorkspaceState(localStorage,workspaceKey);
			if(saved?.chartView?.timeframe!==timeframe)return;
			const first=displayCandles[0].time;
			const last=displayCandles[displayCandles.length-1].time;
			const from=Math.max(first,saved.chartView.from);
			const to=Math.min(last,saved.chartView.to);
			if(to<=from)return;
			window.clearTimeout(viewSaveTimer.current);
			chartRef.current.timeScale().setVisibleRange({from:from as UTCTimestamp,to:to as UTCTimestamp});
			autoFollowRef.current=false;
			setAutoFollow(false);
		}catch(error){
			console.warn('Chart view range could not be restored.',error instanceof Error?error.name:'UnknownError');
		}
	},[displayCandles,timeframe,workspaceKey,workspaceReady]);

	useEffect(()=>{
		const chart=chartRef.current;
		if(!chart||!candleSeries.current)return;
		if(showAverages){
			const palette=readChartTheme();
			if(!fastAverageSeries.current)fastAverageSeries.current=chart.addSeries(LineSeries,{color:palette.accent,lineWidth:1,crosshairMarkerVisible:false,lastValueVisible:false,priceLineVisible:false});
			if(!slowAverageSeries.current)slowAverageSeries.current=chart.addSeries(LineSeries,{color:'#8fb39a',lineWidth:1,crosshairMarkerVisible:false,lastValueVisible:false,priceLineVisible:false});
			fastAverageSeries.current.setData(movingAverage(displayCandles,20));
			slowAverageSeries.current.setData(movingAverage(displayCandles,50));
		}else{
			if(fastAverageSeries.current)chart.removeSeries(fastAverageSeries.current);
			if(slowAverageSeries.current)chart.removeSeries(slowAverageSeries.current);
			fastAverageSeries.current=null;
			slowAverageSeries.current=null;
		}
	},[displayCandles,showAverages]);

	useEffect(()=>{
		const series=candleSeries.current;
		if(!providerHistory||!candlesRef.current.length||!series||!quoteIsCurrent||quotePrice===undefined||!quote)return;
		const timestamp=Date.parse(quote.updatedAt);
		const updated=updateChartCandle(candlesRef.current,quotePrice,timestamp,candleIntervalSeconds,activeInterval);
		if(updated!==candlesRef.current){
			const latest=updated[updated.length-1];
			if(latest){
				series.update({time:latest.time as UTCTimestamp,open:latest.open,high:latest.high,low:latest.low,close:latest.close});
				if(latest.volume!==null)volumeSeries.current?.update({time:latest.time as UTCTimestamp,value:latest.volume,color:latest.close>=latest.open?readChartTheme().positiveFill:readChartTheme().negativeFill});
				candlesRef.current=updated;
				renderedCandlesRef.current=updated;
				setCurrentCandle(latest);
				if(autoFollowRef.current)chartRef.current?.timeScale().scrollToRealTime();
			}
		}
	},[activeInterval,candleIntervalSeconds,providerHistory,quote,quoteIsCurrent,quotePrice]);

	useEffect(()=>{
		const series=candleSeries.current;
		if(currentPriceLine.current&&series)series.removePriceLine(currentPriceLine.current);
		currentPriceLine.current=null;
		if(!series)return;
		series.applyOptions({lastValueVisible:quotePrice===undefined});
		if(quotePrice===undefined)return;
		const palette=readChartTheme();
		currentPriceLine.current=series.createPriceLine({
			price:quotePrice,color:palette.accent,lineWidth:1,lineStyle:LineStyle.Dashed,
			axisLabelVisible:true,title:source==='Aurevia Internal'?'S2':quoteIsCurrent?'LIVE':'DELAYED',
		});
	},[quoteIsCurrent,quotePrice,source]);

	useEffect(()=>{
		const onFullscreenChange=()=>{
			const nativeFullscreen=document.fullscreenElement===wrap.current;
			setIsFullscreen(nativeFullscreen||fullscreenFallback.current);
		};
		document.addEventListener('fullscreenchange',onFullscreenChange);
		return()=>document.removeEventListener('fullscreenchange',onFullscreenChange);
	},[]);

	useEffect(()=>{
		if(!fullscreenFallback.current)return;
		const previousOverflow=document.body.style.overflow;
		const onKeyDown=(event:KeyboardEvent)=>{
			if(event.key==='Escape'){
				fullscreenFallback.current=false;
				setIsFullscreen(false);
			}
		};
		document.body.style.overflow='hidden';
		window.addEventListener('keydown',onKeyDown);
		return()=>{
			document.body.style.overflow=previousOverflow;
			window.removeEventListener('keydown',onKeyDown);
		};
	},[isFullscreen]);

	function zoom(direction:'in'|'out'){
		const timeScale=chartRef.current?.timeScale();
		const range=timeScale?.getVisibleLogicalRange();
		if(!timeScale||!range||displayCandles.length<2)return;
		const center=(range.from+range.to)/2;
		const factor=direction==='in'?.8:1.25;
		const halfWidth=Math.max(5,(range.to-range.from)*factor/2);
		timeScale.setVisibleLogicalRange({from:Math.max(0,center-halfWidth),to:Math.min(Math.max(0,displayCandles.length-1),center+halfWidth)});
	}

	async function toggleFullscreen(){
		setFullscreenError('');
		try{
			if(document.fullscreenElement)await document.exitFullscreen();
			else if(fullscreenFallback.current){
				fullscreenFallback.current=false;
				setIsFullscreen(false);
			}else{
				if(!wrap.current?.requestFullscreen)throw new Error('NATIVE_FULLSCREEN_UNAVAILABLE');
				await wrap.current.requestFullscreen();
			}
		}catch{
			fullscreenFallback.current=true;
			setIsFullscreen(true);
		}
	}

	function followLatest(){
		autoFollowRef.current=true;
		setAutoFollow(true);
		chartRef.current?.timeScale().scrollToRealTime();
	}

	function startReplay(){
		if(!replayOpen)setReplayPosition(Math.min(Math.max(1,displayCandles.length-40),Math.max(0,displayCandles.length-1)));
		setReplayOpen(value=>!value);
		setReplayPlaying(false);
	}

	function submitPriceAlert(event:FormEvent<HTMLFormElement>){
		event.preventDefault();
		const value=Number(alertInput);
		if(!Number.isFinite(value)||value<=0)return;
		setPriceAlert(value);
		setAlertMessage(`Alert set for ${formatChartPrice(value,pricePrecision)} while this chart is open.`);
		setAlertInput('');
		setAlertOpen(false);
	}

	function clearDrawings(){
		const series=candleSeries.current;
		if(!series)return;
		for(const line of drawings.current)series.removePriceLine(line);
		drawings.current=[];
		setDrawingCount(0);
	}

	const shown=hovered||currentCandle||displayCandles[displayCandles.length-1];
	const marketStatus=historyStale?'STALE':quoteOnly?(internalDemoQuote?'SIMULATED':'QUOTE ONLY'):quoteIsCurrent?(internalDemoQuote?'SIMULATED':'CURRENT'):quotePrice!==undefined?'DELAYED':providerHistory?'HISTORY':'UNAVAILABLE';
	const marketStatusLabel=marketStatus==='SIMULATED'?'S2':marketStatus;
	const unavailableMessage=!chartHistoryAvailable&&source
		?`Provider-backed candles are unavailable (${source} is indicative, not live market history).`
		:!source?'Market data source is unavailable.':undefined;
	const candleIsUp=shown?shown.close>=shown.open:false;
	const candleChange=shown?shown.close-shown.open:0;
	const candleChangePercent=shown?.open?candleChange/shown.open*100:0;
	const marketStatsQuote=quoteIsUsable?quote:undefined;
	const marketPeriod=marketStatsQuote?.asset.type==='CRYPTO'?'24H':'DAY';
	const replayMaximum=Math.max(0,displayCandles.length-1);

	return <div className={`live-chart-wrap ${isFullscreen?'is-fullscreen':''}`} ref={wrap}>
		{marketStatsQuote&&<div className="live-chart-market-summary" role="region" aria-label="Market summary">
			<div className="live-chart-market-last"><span>LAST PRICE</span><strong>{formatChartPrice(marketStatsQuote.price,pricePrecision)} {marketStatsQuote.asset.currency}</strong><small className={marketStatsQuote.changePercent>=0?'is-up':'is-down'}>{marketStatsQuote.changeKnown===false?'Change unavailable':`${formatSignedPrice(marketStatsQuote.change,pricePrecision)} (${formatSignedPercent(marketStatsQuote.changePercent)})`}</small></div>
			<MarketStat label={`${marketPeriod} CHANGE`} value={marketStatsQuote.changeKnown===false?'—':formatSignedPercent(marketStatsQuote.changePercent)} positive={marketStatsQuote.changePercent>=0}/>
			<MarketStat label={`${marketPeriod} HIGH`} value={marketStatsQuote.dayHigh===null?'—':formatChartPrice(marketStatsQuote.dayHigh,pricePrecision)}/>
			<MarketStat label={`${marketPeriod} LOW`} value={marketStatsQuote.dayLow===null?'—':formatChartPrice(marketStatsQuote.dayLow,pricePrecision)}/>
			<MarketStat label="VOLUME" value={marketStatsQuote.volume===null?'—':formatVolume(marketStatsQuote.volume)}/>
		</div>}
		<div className="live-chart-toolbar" role="toolbar" aria-label="Chart display controls">
			<div className="live-chart-timeframes" role="group" aria-label="Chart timeframe">
				{CHART_TIMEFRAMES.map(item=><button type="button" key={item.id} aria-pressed={timeframe===item.id} onClick={()=>onTimeframeChange(item.id)}>{item.label}</button>)}
			</div>
			<div className="live-chart-tools">
				<button type="button" aria-pressed={showAverages} onClick={()=>setShowAverages(value=>!value)}>MA</button>
				<button type="button" aria-pressed={showRsi} onClick={()=>setShowRsi(value=>!value)}>RSI</button>
				<button type="button" aria-pressed={showMacd} onClick={()=>setShowMacd(value=>!value)}>MACD</button>
				<button type="button" aria-pressed={drawingEnabled} onClick={()=>{drawingMode.current=!drawingMode.current;setDrawingEnabled(drawingMode.current)}}>Draw</button>
				<button type="button" aria-expanded={alertOpen} onClick={()=>setAlertOpen(value=>!value)}>Alert</button>
				<button type="button" aria-expanded={replayOpen} onClick={startReplay}>Replay</button>
				<button type="button" aria-expanded={settingsOpen} onClick={()=>setSettingsOpen(value=>!value)}>Settings</button>
				<button type="button" aria-label="Zoom in" title="Zoom in" onClick={()=>zoom('in')}>+</button>
				<button type="button" aria-label="Zoom out" title="Zoom out" onClick={()=>zoom('out')}>−</button>
				<button type="button" aria-pressed={autoFollow} onClick={followLatest}>Latest</button>
				<button type="button" aria-label={isFullscreen?'Exit full screen':'Enter full screen'} onClick={()=>void toggleFullscreen()}>{isFullscreen?'Exit full screen':'Full screen'}</button>
				{onBuy&&<button type="button" className="live-chart-buy" onClick={onBuy}>Buy</button>}
				{onSell&&<button type="button" className="live-chart-sell" onClick={onSell}>Sell</button>}
			</div>
			<span className={`live-chart-data-status is-${quoteOnly?'quote-only':marketStatus.toLowerCase()}`}>{marketStatusLabel}{quote&&quoteIsCurrent?` · ${internalDemoQuote?'Aurevia DEMO':quote.source}`:source?` · ${internalDemoQuote?'Aurevia DEMO':source}`:''}</span>
		</div>
		{alertOpen&&<form className="live-chart-control-panel" onSubmit={submitPriceAlert}>
			<label htmlFor="live-chart-alert-price">Alert when price crosses</label>
			<input id="live-chart-alert-price" inputMode="decimal" type="number" min="0" step="any" value={alertInput} onChange={event=>setAlertInput(event.target.value)} placeholder="Enter price" required/>
			<button type="submit">Set alert</button>
			{priceAlert!==null&&<button type="button" onClick={()=>{setPriceAlert(null);setAlertMessage('Price alert removed.')}}>Remove alert</button>}
		</form>}
		{replayOpen&&<div className="live-chart-control-panel live-chart-replay">
			<strong>Historical replay</strong>
			<button type="button" onClick={()=>setReplayPosition(value=>Math.max(1,value-1))} disabled={displayCandles.length<2||replayPosition<=1} aria-label="Previous candle">−</button>
			<button type="button" onClick={()=>setReplayPlaying(value=>!value)} disabled={displayCandles.length<2}>{replayPlaying?'Pause':'Play'}</button>
			<button type="button" onClick={()=>setReplayPosition(value=>Math.min(replayMaximum,value+1))} disabled={!displayCandles.length||replayPosition>=replayMaximum} aria-label="Next candle">+</button>
			<input type="range" min={displayCandles.length>1?1:0} max={replayMaximum} value={Math.min(Math.max(displayCandles.length>1?1:0,replayPosition),replayMaximum)} onChange={event=>setReplayPosition(Number(event.target.value))} aria-label="Replay candle position" disabled={displayCandles.length<2}/>
			<span>{displayCandles[replayPosition]?.time?formatCandleTime(displayCandles[replayPosition].time,activeInterval):'No candles loaded'}</span>
		</div>}
		{settingsOpen&&<div className="live-chart-control-panel live-chart-settings">
			<strong>Chart settings</strong>
			<label><input type="checkbox" checked={showVolume} onChange={event=>setShowVolume(event.target.checked)}/> Show volume</label>
			<label><input type="checkbox" checked={autoFollow} onChange={event=>{autoFollowRef.current=event.target.checked;setAutoFollow(event.target.checked);if(event.target.checked)chartRef.current?.timeScale().scrollToRealTime()}}/> Follow latest candle</label>
			<button type="button" onClick={clearDrawings} disabled={drawingCount===0}>Clear drawings</button>
		</div>}
		<div className={`live-chart-readout ${shown&&!quoteOnly?(candleIsUp?'is-up':'is-down'):''}`} aria-live="polite">
			<div className="live-chart-readout-heading">
				{shown&&<>
					<span className="live-chart-candle-time">{formatCandleTime(shown.time,activeInterval)}</span>
					{!quoteOnly&&<>
						<span className={`live-chart-candle-direction ${candleIsUp?'is-up':'is-down'}`}>{candleIsUp?'Bullish':'Bearish'}</span>
						<span className={`live-chart-candle-change ${candleIsUp?'is-up':'is-down'}`}>{formatSignedPrice(candleChange,pricePrecision)} ({formatSignedPercent(candleChangePercent)})</span>
					</>}
				</>}
				{quote&&quoteIsUsable&&!quoteOnly&&<span className="live-chart-update">{quoteIsCurrent?'QUOTE':'LAST QUOTE'} {new Date(quote.updatedAt).toLocaleTimeString()}</span>}
				{quoteOnly&&quote&&quoteIsUsable&&<span className="live-chart-update">LATEST VERIFIED QUOTE {new Date(quote.updatedAt).toLocaleTimeString()}</span>}
			</div>
			{shown
				?quoteOnly
					?<div className="live-chart-readout-values"><span className="live-chart-quote-mark">OHLC history is unavailable; no candlesticks are shown.</span></div>
					:<div className="live-chart-readout-values" aria-label="Open, high, low, close and volume">
						<CandleValue label="O" value={shown.open} precision={pricePrecision}/>
						<CandleValue label="H" value={shown.high} precision={pricePrecision}/>
						<CandleValue label="L" value={shown.low} precision={pricePrecision}/>
						<CandleValue label="C" value={shown.close} precision={pricePrecision} emphasis/>
						<CandleValue label="V" value={shown.volume===null?null:formatVolume(shown.volume)} precision={pricePrecision}/>
					</div>
				:quoteOnly&&quoteIsUsable
					?<div className="live-chart-readout-values"><span className="live-chart-quote-mark">Latest quote is shown above. OHLC history is unavailable.</span></div>
				:<div className="live-chart-readout-values"><span>{loading?'Loading chart…':unavailableMessage||'OHLC values unavailable'}</span></div>}
		</div>
		<div className="live-chart-plot">
			<div className={`live-chart-canvas ${drawingEnabled?'is-drawing':''}`} style={isFullscreen?{minHeight:0,flex:1}:undefined} ref={host} aria-hidden={!chartHistoryAvailable||!displayCandles.length}/>
			{!displayCandles.length&&<div className="live-chart-empty-state" role={error?'alert':'status'}>
				<span>{loading?'Loading provider chart history…':quoteOnly&&quoteIsUsable?'OHLC history is unavailable; showing the latest verified quote only.':error||unavailableMessage||'No historical candles are available for this instrument and timeframe.'}</span>
				{!loading&&onRetry&&<button type="button" onClick={onRetry}>Retry chart data</button>}
			</div>}
		</div>
		{(showRsi||showMacd)&&<div className="live-chart-indicators">
			{showRsi&&<IndicatorPanel title="RSI 14" values={rsiValues} fixedRange={[0,100]} lastValue={rsiValues.at(-1)?.value}/>}
			{showMacd&&<IndicatorPanel title="MACD 12 · 26 · 9" values={macdValues} lastValue={macdValues.at(-1)?.value}/>}
		</div>}
		{priceAlert!==null&&<p className="live-chart-message" role="status">Price alert active at {formatChartPrice(priceAlert,pricePrecision)} while this chart is open.</p>}
		{alertMessage&&<p className="live-chart-message" role="status">{alertMessage}</p>}
		{unavailableMessage&&displayCandles.length>0&&<div className="live-chart-message" role="status">{unavailableMessage}</div>}
		{quoteOnly&&displayCandles.length>0&&<div className="live-chart-message" role="status">Historical candles unavailable. Showing the latest verified provider quote only.</div>}
		{error&&displayCandles.length>0&&<div className="live-chart-message" role="alert">{error}</div>}
		{fullscreenError&&<div className="live-chart-message" role="alert">{fullscreenError}</div>}
	</div>;
}

function createCandleSeries(chart:IChartApi,palette:ReturnType<typeof readChartTheme>):CandleSeries{
	return chart.addSeries(CandlestickSeries,candleSeriesOptions(palette));
}

function candleSeriesOptions(palette:ReturnType<typeof readChartTheme>){
	return {
		...candleSeriesThemeOptions(palette),lastValueVisible:true,priceLineVisible:false,
	};
}

function candleSeriesThemeOptions(palette:ReturnType<typeof readChartTheme>){
	return {
		upColor:palette.positive,downColor:palette.negative,borderVisible:true,borderUpColor:palette.positive,borderDownColor:palette.negative,
		wickVisible:true,wickUpColor:palette.positive,wickDownColor:palette.negative,
	};
}

function syncCandleSeries(series:CandleSeries,volume:ISeriesApi<'Histogram'>,previous:ChartCandle[],next:ChartCandle[],palette:ReturnType<typeof readChartTheme>){
	if(!previous.length||next.length<previous.length){
		series.setData(candleSeriesData(next));
		volume.setData(volumeData(next,palette));
		return;
	}
	let commonPrefix=0;
	while(commonPrefix<previous.length&&commonPrefix<next.length&&sameCandle(previous[commonPrefix],next[commonPrefix]))commonPrefix++;
	if(commonPrefix===next.length&&next.length===previous.length)return;
	if(commonPrefix<previous.length-1){
		series.setData(candleSeriesData(next));
		volume.setData(volumeData(next,palette));
		return;
	}
	for(let index=Math.max(0,commonPrefix-1);index<next.length;index++){
		const candle=next[index];
		series.update({time:candle.time as UTCTimestamp,open:candle.open,high:candle.high,low:candle.low,close:candle.close});
		if(candle.volume===null){
			if(previous[index]?.volume!==null&&previous[index]?.volume!==undefined)volume.setData(volumeData(next,palette));
		}else{
			volume.update({
				time:candle.time as UTCTimestamp,value:candle.volume,
				color:candle.close>=candle.open?palette.positiveFill:palette.negativeFill,
			});
		}
	}
}

function sameCandle(left:ChartCandle,right:ChartCandle){
	return left.time===right.time&&left.open===right.open&&left.high===right.high&&left.low===right.low&&left.close===right.close&&left.volume===right.volume;
}

function candleSeriesData(candles:ChartCandle[]){
	return candles.map(({time,open,high,low,close})=>({time:time as UTCTimestamp,open,high,low,close}));
}

function volumeData(candles:ChartCandle[],palette:ReturnType<typeof readChartTheme>){
	return candles.flatMap(candle=>candle.volume===null?[]:[{
		time:candle.time as UTCTimestamp,value:candle.volume,
		color:candle.close>=candle.open?palette.positiveFill:palette.negativeFill,
	}]);
}

function movingAverage(candles:ChartCandle[],period:number){
	return candles.flatMap((candle,index)=>{
		if(index+1<period)return [];
		const values=candles.slice(index+1-period,index+1);
		return [{time:candle.time as UTCTimestamp,value:values.reduce((sum,row)=>sum+row.close,0)/period}];
	});
}

function calculateRsi(candles:ChartCandle[],period=14):IndicatorValue[]{
	if(candles.length<=period)return [];
	let gains=0,losses=0;
	for(let index=1;index<=period;index++){
		const change=candles[index].close-candles[index-1].close;
		gains+=Math.max(0,change);
		losses+=Math.max(0,-change);
	}
	let averageGain=gains/period,averageLoss=losses/period;
	const result:IndicatorValue[]=[];
	for(let index=period;index<candles.length;index++){
		if(index>period){
			const change=candles[index].close-candles[index-1].close;
			averageGain=(averageGain*(period-1)+Math.max(0,change))/period;
			averageLoss=(averageLoss*(period-1)+Math.max(0,-change))/period;
		}
		const value=averageLoss===0?(averageGain===0?50:100):100-100/(1+averageGain/averageLoss);
		result.push({time:candles[index].time,value});
	}
	return result;
}

function calculateMacd(candles:ChartCandle[]):IndicatorValue[]{
	if(candles.length<26)return [];
	const fast=ema(candles.map(candle=>candle.close),12);
	const slow=ema(candles.map(candle=>candle.close),26);
	return candles.flatMap((candle,index)=>index<25?[]:[{time:candle.time,value:fast[index]-slow[index]}]);
}

function ema(values:number[],period:number){
	const result=Array<number>(values.length);
	const multiplier=2/(period+1);
	result[0]=values[0];
	for(let index=1;index<values.length;index++)result[index]=values[index]*multiplier+result[index-1]*(1-multiplier);
	return result;
}

function IndicatorPanel({title,values,fixedRange,lastValue}:{title:string;values:IndicatorValue[];fixedRange?:[number,number];lastValue?:number}){
	const visible=values.slice(-80);
	const low=fixedRange?.[0]??Math.min(0,...visible.map(item=>item.value));
	const high=fixedRange?.[1]??Math.max(0,...visible.map(item=>item.value));
	const range=high-low||1;
	const points=visible.map((item,index)=>`${visible.length<=1?50:index/(visible.length-1)*100},${45-(item.value-low)/range*38}`).join(' ');
	return <div className="live-chart-indicator" role="img" aria-label={`${title}${lastValue===undefined?'':` ${lastValue.toFixed(2)}`}`}>
		<span>{title}</span><b>{lastValue===undefined?'—':lastValue.toFixed(2)}</b>
		<svg viewBox="0 0 100 48" preserveAspectRatio="none" aria-hidden="true">
			{fixedRange&&<><line x1="0" x2="100" y1="18.4" y2="18.4"/><line x1="0" x2="100" y1="33.6" y2="33.6"/></>}
			<polyline points={points}/>
		</svg>
	</div>;
}

function formatChartPrice(value:number,precision=pricePrecisionForValue(value)){return value.toLocaleString(undefined,{minimumFractionDigits:Math.min(2,precision),maximumFractionDigits:precision});}
function pricePrecisionForValue(value:number){return value<.01?8:value<1?6:value<10?5:2;}
function formatSignedPrice(value:number,precision:number){return `${value>0?'+':''}${formatChartPrice(value,precision)}`;}
function formatSignedPercent(value:number){return `${value>0?'+':''}${value.toFixed(2)}%`;}
function formatVolume(value:number){return new Intl.NumberFormat(undefined,{notation:'compact',maximumFractionDigits:2}).format(value);}
function formatCandleTime(value:number,interval:string){
	const date=new Date(value*1000);
	const options:Intl.DateTimeFormatOptions=/^\d+(m|h)$/.test(interval)
		?{month:'short',day:'2-digit',hour:'2-digit',minute:'2-digit'}
		:{year:'numeric',month:'short',day:'2-digit'};
	return date.toLocaleString(undefined,options);
}

function CandleValue({label,value,precision,emphasis=false}:{label:string;value:number|string|null;precision:number;emphasis?:boolean}){
	return <span className={`live-chart-value ${emphasis?'is-emphasis':''}`}>
		<span>{label}</span>{' '}<b>{value===null?'—':typeof value==='number'?formatChartPrice(value,precision):value}</b>
	</span>;
}

function MarketStat({label,value,positive}:{label:string;value:string;positive?:boolean}){
	return <div className={`live-chart-market-stat ${positive===undefined?'':positive?'is-up':'is-down'}`}>
		<span>{label}</span><b>{value}</b>
	</div>;
}
