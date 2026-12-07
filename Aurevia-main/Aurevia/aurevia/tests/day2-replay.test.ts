import {describe,expect,it} from 'vitest';
import {
	DAY2_SESSION_MINUTES,getDay2ExecutionCandle,getDay2ReplayClock,getLatestCompletedDay2Candle,
	hashDay2Dataset,parseDay2Dataset,type Day2Candle,
} from '@/lib/day2-replay';

function candle(time:number,close=100):Day2Candle{
	return {
		time,open:close,high:close+1,low:close-1,close,volume:10,
		providerTimestamp:new Date(time*1_000).toISOString(),
		retrievedAt:'2026-01-01T00:00:00.000Z',
	};
}

describe('Day2 deterministic historical replay',()=>{
	it('advances one historical minute per elapsed real second and clamps at 48 hours',()=>{
		const historicalStartAt=new Date('2026-01-01T00:00:00.000Z');
		const session={historicalStartAt,historicalEndAt:new Date(historicalStartAt.getTime()+48*60*60_000),
			replayStartedAt:new Date('2026-01-02T00:00:00.000Z')};

		expect(getDay2ReplayClock(session,new Date(session.replayStartedAt.getTime()+1_000))).toMatchObject({
			elapsedSeconds:1,elapsedMinutes:1,replayAt:new Date(historicalStartAt.getTime()+60_000),
			progressPercent:100/DAY2_SESSION_MINUTES,isComplete:false,
		});
		expect(getDay2ReplayClock(session,new Date(session.replayStartedAt.getTime()+49*60*60_000))).toMatchObject({
			elapsedMinutes:DAY2_SESSION_MINUTES,replayAt:session.historicalEndAt,isComplete:true,progressPercent:100,
		});
	});

	it('uses only completed candles and rejects missing replay-minute candles',()=>{
		const candles=[candle(60,102),candle(120,103)];
		const replayAt=new Date(120_000);

		expect(getLatestCompletedDay2Candle(candles,replayAt)).toEqual(candles[0]);
		expect(getDay2ExecutionCandle(candles,replayAt)).toEqual(candles[0]);
		expect(getDay2ExecutionCandle(candles,new Date(240_000))).toBeNull();
		expect(getLatestCompletedDay2Candle(candles,new Date(60_000))).toBeNull();
	});

	it('hashes snapshots deterministically and rejects altered or invalid data',()=>{
		const candles=[candle(0),candle(60,101)];
		const hash=hashDay2Dataset(candles);

		expect(hashDay2Dataset(candles)).toBe(hash);
		expect(parseDay2Dataset(candles,hash)).toEqual(candles);
		expect(parseDay2Dataset([{...candles[0],close:999},candles[1]],hash)).toBeNull();
		expect(parseDay2Dataset([{...candles[0],high:1},candles[1]],hashDay2Dataset([
			{...candles[0],high:1},candles[1],
		]))).toBeNull();
	});
});
