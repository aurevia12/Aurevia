export type ChartCandle = {
	time:number;
	open:number;
	high:number;
	low:number;
	close:number;
	volume:number|null;
};

export type ChartLogicalRange={from:number;to:number};
export type ChartCandleSyncPlan={kind:'replace'}|{kind:'unchanged'}|{kind:'incremental';startIndex:number};

const chartRightOffset=6;

export function chartCandleSyncPlan(previous:ChartCandle[],next:ChartCandle[]):ChartCandleSyncPlan{
	if(!previous.length||next.length<previous.length)return {kind:'replace'};
	let commonPrefix=0;
	while(commonPrefix<previous.length&&commonPrefix<next.length&&sameCandle(previous[commonPrefix],next[commonPrefix]))commonPrefix++;
	if(commonPrefix===next.length&&next.length===previous.length)return {kind:'unchanged'};
	if(commonPrefix<previous.length-1)return {kind:'replace'};
	return {kind:'incremental',startIndex:Math.max(0,Math.min(commonPrefix,previous.length-1))};
}

export function chartIntervalSeconds(interval:string|undefined,fallback=60){
	const match=interval?.match(/^(\d+)(m|h|d|w|wk|mo)$/);
	if(!match)return fallback;
	const amount=Number(match[1]);
	const unitSeconds:Record<string,number>={m:60,h:3_600,d:86_400,w:604_800,wk:604_800,mo:2_592_000};
	const unit=match[2];
	if(!Number.isFinite(amount)||amount<1||!(unit in unitSeconds))return fallback;
	return amount*unitSeconds[unit];
}

export function initialChartLogicalRange(candleCount:number,chartWidth:number):ChartLogicalRange|null{
	if(!Number.isInteger(candleCount)||candleCount<2||!Number.isFinite(chartWidth)||chartWidth<=0)return null;
	const plotWidth=Math.max(0,chartWidth-76);
	const visibleCount=Math.min(candleCount,Math.max(24,Math.min(120,Math.floor(plotWidth/8)-chartRightOffset)));
	return {from:Math.max(0,candleCount-visibleCount),to:candleCount-1+chartRightOffset};
}

export function chartPricePrecision(candles:ChartCandle[],assetType?:'INDEX'|'STOCK'|'FOREX'|'CRYPTO',referencePrice?:number){
	const values=candles.flatMap(candle=>[candle.open,candle.high,candle.low,candle.close]);
	if(typeof referencePrice==='number'&&Number.isFinite(referencePrice))values.push(referencePrice);
	const observed=values.reduce((precision,value)=>Math.max(precision,decimalPlaces(value)),2);
	const lastPrice=referencePrice??candles[candles.length-1]?.close;
	const instrumentMinimum=assetType==='FOREX'?5:
		assetType==='CRYPTO'&&lastPrice!==undefined?(lastPrice<.01?8:lastPrice<1?6:2):2;
	return Math.min(8,Math.max(observed,instrumentMinimum));
}

export function normalizeChartCandles(candles:ChartCandle[]):ChartCandle[]{
	const byTime=new Map<number,ChartCandle>();
	for(const candle of candles){
		if(!Number.isFinite(candle.time)||!Number.isInteger(candle.time)||
			![candle.open,candle.high,candle.low,candle.close].every(value=>Number.isFinite(value)&&value>0)||
			candle.high<Math.max(candle.open,candle.close)||candle.low>Math.min(candle.open,candle.close)||
			candle.volume!==null&&(!Number.isFinite(candle.volume)||candle.volume<0))continue;
		byTime.set(candle.time,candle);
	}
	return [...byTime.values()].sort((left,right)=>left.time-right.time);
}

export function aggregateChartCandles(candles:ChartCandle[],interval:'3m'|'4h'|'1wk'|'1mo'):ChartCandle[]{
	const normalized=normalizeChartCandles(candles);
	const grouped=new Map<number,ChartCandle[]>();
	for(const candle of normalized){
		let time:number;
		if(interval==='3m')time=Math.floor(candle.time/180)*180;
		else if(interval==='4h')time=Math.floor(candle.time/14_400)*14_400;
		else if(interval==='1wk'){
			const date=new Date(candle.time*1000);
			date.setUTCHours(0,0,0,0);
			date.setUTCDate(date.getUTCDate()-(date.getUTCDay()+6)%7);
			time=Math.floor(date.getTime()/1000);
		}else{
			const date=new Date(candle.time*1000);
			time=Date.UTC(date.getUTCFullYear(),date.getUTCMonth(),1)/1000;
		}
		grouped.set(time,[...(grouped.get(time)??[]),candle]);
	}
	return [...grouped].map(([time,rows])=>({
		time,
		open:rows[0].open,
		high:Math.max(...rows.map(row=>row.high)),
		low:Math.min(...rows.map(row=>row.low)),
		close:rows[rows.length-1].close,
		volume:rows.every(row=>row.volume!==null)?rows.reduce((total,row)=>total+(row.volume??0),0):null,
	}));
}

export function updateChartCandle(candles:ChartCandle[],price:number,timestamp:number,intervalSeconds=60,interval?:string):ChartCandle[]{
	if(!Number.isFinite(price)||price<=0||!Number.isFinite(timestamp)||!Number.isFinite(intervalSeconds)||intervalSeconds<1)return candles;
	const time=candleStart(timestamp,intervalSeconds,interval);
	const latest=candles[candles.length-1];
	if(!latest||time!==latest.time)return candles;
	return [
		...candles.slice(0,-1),
		{...latest,high:Math.max(latest.high,price),low:Math.min(latest.low,price),close:price},
	];
}

function candleStart(timestamp:number,intervalSeconds:number,interval?:string){
	const date=new Date(timestamp);
	if(interval==='1wk'){
		date.setUTCHours(0,0,0,0);
		date.setUTCDate(date.getUTCDate()-(date.getUTCDay()+6)%7);
		return Math.floor(date.getTime()/1000);
	}
	if(interval==='1mo')return Date.UTC(date.getUTCFullYear(),date.getUTCMonth(),1)/1000;
	return Math.floor(timestamp/1000/intervalSeconds)*intervalSeconds;
}

function decimalPlaces(value:number){
	const [coefficient,exponentText]=Math.abs(value).toString().toLowerCase().split('e');
	const fractionalDigits=coefficient.split('.')[1]?.length??0;
	return Math.max(0,fractionalDigits-Number(exponentText||0));
}

function sameCandle(left:ChartCandle,right:ChartCandle){
	return left.time===right.time&&left.open===right.open&&left.high===right.high&&left.low===right.low&&left.close===right.close&&left.volume===right.volume;
}
