import {createHash} from 'node:crypto';
import type {MarketCandle} from '@/lib/live-market';

export const DAY2_SESSION_MINUTES=48*60;
export const DAY2_SESSION_SECONDS=DAY2_SESSION_MINUTES;
export const DAY2_CANDLE_INTERVAL_MS=60_000;
export const DAY2_STARTING_BALANCE='10000';

export type Day2Candle=MarketCandle&{
	providerTimestamp:string;
	retrievedAt:string;
};

export function getDay2ReplayClock(
	session:{historicalStartAt:Date;historicalEndAt:Date;replayStartedAt:Date|null},
	now=new Date(),
){
	const elapsedSeconds=session.replayStartedAt
		?Math.max(0,Math.floor((now.getTime()-session.replayStartedAt.getTime())/1_000))
		:0;
	const elapsedMinutes=Math.min(DAY2_SESSION_MINUTES,elapsedSeconds);
	const replayAt=new Date(session.historicalStartAt.getTime()+elapsedMinutes*DAY2_CANDLE_INTERVAL_MS);
	return {
		replayAt,
		elapsedSeconds,
		elapsedMinutes,
		progressPercent:elapsedMinutes/DAY2_SESSION_MINUTES*100,
		isComplete:elapsedMinutes>=DAY2_SESSION_MINUTES,
	};
}

export function getLatestCompletedDay2Candle(candles:readonly Day2Candle[],replayAt:Date){
	const eligible=candles.filter(candle=>candle.time*1_000+DAY2_CANDLE_INTERVAL_MS<=replayAt.getTime());
	return eligible.at(-1)??null;
}

export function getDay2ExecutionCandle(candles:readonly Day2Candle[],replayAt:Date){
	const candle=getLatestCompletedDay2Candle(candles,replayAt);
	if(!candle||candle.time*1_000+DAY2_CANDLE_INTERVAL_MS!==replayAt.getTime())return null;
	return candle;
}

export function countDay2CandleGaps(candles:readonly Pick<MarketCandle,'time'>[]){
	let gaps=0;
	for(let index=1;index<candles.length;index++){
		const previous=candles[index-1].time;
		const current=candles[index].time;
		gaps+=Math.max(0,Math.floor((current-previous)/60)-1);
	}
	return gaps;
}

function canonicalize(value:unknown):unknown{
	if(Array.isArray(value))return value.map(canonicalize);
	if(value&&typeof value==='object'){
		return Object.fromEntries(Object.entries(value).sort(([left],[right])=>left.localeCompare(right))
			.map(([key,item])=>[key,canonicalize(item)]));
	}
	return value;
}

export function hashDay2Dataset(candles:readonly Day2Candle[]){
	return createHash('sha256').update(JSON.stringify(canonicalize(candles))).digest('hex');
}

export function parseDay2Dataset(value:unknown,expectedHash:string):Day2Candle[]|null{
	if(!Array.isArray(value))return null;
	const candles:Day2Candle[]=[];
	for(const item of value){
		if(!item||typeof item!=='object'||Array.isArray(item))return null;
		const row=item as Record<string,unknown>;
		if(typeof row.time!=='number'||!Number.isSafeInteger(row.time)||
			![row.open,row.high,row.low,row.close].every(price=>typeof price==='number'&&Number.isFinite(price)&&price>0)||
			!(row.volume===null||typeof row.volume==='number'&&Number.isFinite(row.volume)&&row.volume>=0)||
			typeof row.providerTimestamp!=='string'||Date.parse(row.providerTimestamp)!==row.time*1_000||
			typeof row.retrievedAt!=='string'||!Number.isFinite(Date.parse(row.retrievedAt))){
			return null;
		}
		const candle=row as unknown as Day2Candle;
		if(candle.high<Math.max(candle.open,candle.close,candle.low)||candle.low>Math.min(candle.open,candle.close,candle.high))return null;
		candles.push(candle);
	}
	if(!candles.length||candles.some((candle,index)=>index>0&&candles[index-1].time>=candle.time))return null;
	return hashDay2Dataset(candles)===expectedHash?candles:null;
}
