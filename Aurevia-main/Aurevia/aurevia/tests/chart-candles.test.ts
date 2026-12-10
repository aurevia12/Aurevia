import {describe,expect,it} from 'vitest';
import {aggregateChartCandles,chartCandleSyncPlan,chartIntervalSeconds,chartPricePrecision,initialChartLogicalRange,normalizeChartCandles,updateChartCandle,type ChartCandle} from '@/lib/chart-candles';
import {CHART_TIMEFRAMES} from '@/lib/live-market';

const initial:ChartCandle[]=[{time:120,open:10,high:11,low:9,close:10.5,volume:12}];

describe('chart candle updates',()=>{
	it('exposes the standard chart intervals in one consistent order',()=>{
		expect(CHART_TIMEFRAMES.map(item=>item.label)).toEqual(['1m','5m','15m','30m','1H','4H','1D','1W']);
	});

	it('converts provider intervals to candle durations',()=>{
		expect(chartIntervalSeconds('5m')).toBe(300);
		expect(chartIntervalSeconds('1h')).toBe(3_600);
		expect(chartIntervalSeconds('4h')).toBe(14_400);
		expect(chartIntervalSeconds('1wk')).toBe(604_800);
		expect(chartIntervalSeconds('1mo')).toBe(2_592_000);
		expect(chartIntervalSeconds('unknown')).toBe(60);
	});

	it('chooses a readable initial window based on chart width',()=>{
		expect(initialChartLogicalRange(200,396)).toEqual({from:166,to:205});
		expect(initialChartLogicalRange(200,250)).toEqual({from:176,to:205});
		expect(initialChartLogicalRange(12,1_200)).toEqual({from:0,to:17});
		expect(initialChartLogicalRange(1,800)).toBeNull();
		expect(initialChartLogicalRange(80,0)).toBeNull();
	});

	it('updates only the latest candle when a quote changes and starts there on append',()=>{
		const previous:ChartCandle[]=[
			{time:60,open:10,high:11,low:9,close:10.5,volume:1},
			{time:120,open:10.5,high:12,low:10,close:11.5,volume:2},
			{time:180,open:11.5,high:13,low:11,close:12.5,volume:3},
		];
		const changedLatest=[...previous.slice(0,-1),{...previous[2],high:14,close:13.5}];
		const appended=[...previous,{time:240,open:12.5,high:14,low:12,close:13.5,volume:4}];

		expect(chartCandleSyncPlan(previous,changedLatest)).toEqual({kind:'incremental',startIndex:2});
		expect(chartCandleSyncPlan(previous,appended)).toEqual({kind:'incremental',startIndex:2});
		expect(chartCandleSyncPlan(previous,previous)).toEqual({kind:'unchanged'});
		expect(chartCandleSyncPlan(previous,[{...previous[0],close:10},...previous.slice(1)])).toEqual({kind:'replace'});
	});

	it('chooses price precision from the instrument and unmodified OHLC values',()=>{
		const forex:ChartCandle[]=[{time:60,open:1.08321,high:1.08402,low:1.08291,close:1.08344,volume:null}];
		const stock:ChartCandle[]=[{time:60,open:123.45,high:123.456,low:123.4,close:123.456,volume:1}];
		const smallCrypto:ChartCandle[]=[{time:60,open:.0042,high:.00425,low:.0041,close:.00422,volume:1}];
		expect(chartPricePrecision(forex,'FOREX')).toBe(5);
		expect(chartPricePrecision(stock,'STOCK')).toBe(3);
		expect(chartPricePrecision(smallCrypto,'CRYPTO')).toBe(8);
		expect(chartPricePrecision([],'CRYPTO',.00000012)).toBe(8);
		expect(chartPricePrecision([],'FOREX')).toBe(5);
	});

	it('normalizes provider candles into unique chronological bars without altering OHLCV',()=>{
		const rows:ChartCandle[]=[
			{time:120,open:11,high:12,low:10,close:11.5,volume:2},
			{time:60,open:10,high:11,low:9,close:10.5,volume:1},
			{time:60,open:10,high:11,low:9,close:10.5,volume:1},
			{time:180,open:12,high:11,low:10,close:11,volume:3},
		];
		expect(normalizeChartCandles(rows)).toEqual(rows.slice(0,2).reverse());
	});

	it('aggregates four hourly provider bars without duplicating timestamps or inventing volume',()=>{
		const candles:ChartCandle[]=[
			{time:0,open:10,high:12,low:9,close:11,volume:3},
			{time:3_600,open:11,high:14,low:10,close:13,volume:4},
			{time:7_200,open:13,high:15,low:12,close:14,volume:null},
			{time:10_800,open:14,high:16,low:13,close:15,volume:2},
			{time:14_400,open:15,high:17,low:14,close:16,volume:5},
		];
		expect(aggregateChartCandles(candles,'4h')).toEqual([
			{time:0,open:10,high:16,low:9,close:15,volume:null},
			{time:14_400,open:15,high:17,low:14,close:16,volume:5},
		]);
	});

	it('aggregates one-minute OHLCV into accurate three-minute candles',()=>{
		const candles:ChartCandle[]=[
			{time:60,open:10,high:12,low:9,close:11,volume:2},
			{time:120,open:11,high:13,low:10,close:12,volume:3},
			{time:180,open:12,high:14,low:11,close:13,volume:5},
			{time:240,open:13,high:15,low:12,close:14,volume:null},
		];
		expect(aggregateChartCandles(candles,'3m')).toEqual([
			{time:0,open:10,high:13,low:9,close:12,volume:5},
			{time:180,open:12,high:15,low:11,close:14,volume:null},
		]);
	});

	it('updates existing weekly and monthly provider candles at calendar boundaries',()=>{
		const time=Date.parse('2026-11-18T12:00:00Z');
		const weeklyStart=Date.parse('2026-11-16T00:00:00Z')/1000;
		const monthlyStart=Date.parse('2026-11-01T00:00:00Z')/1000;
		const weekly=updateChartCandle([{time:weeklyStart,open:10,high:11,low:9,close:10.5,volume:4}],12,time,604_800,'1wk');
		const monthly=updateChartCandle([{time:monthlyStart,open:10,high:11,low:9,close:10.5,volume:4}],12,time,2_592_000,'1mo');
		expect(weekly).toEqual([{time:weeklyStart,open:10,high:12,low:9,close:12,volume:4}]);
		expect(monthly).toEqual([{time:monthlyStart,open:10,high:12,low:9,close:12,volume:4}]);
	});

	it('updates the forming interval candle without changing its open',()=>{
		const updated=updateChartCandle(initial,12,150_500,60);
		expect(updated).toEqual([{time:120,open:10,high:12,low:9,close:12,volume:12}]);
	});

	it('does not invent a candle when a quote advances beyond the last provider interval',()=>{
		const updated=updateChartCandle(initial,12,180_000,60);
		expect(updated).toBe(initial);
	});

	it('does not create quote-only candles without provider history',()=>{
		const empty:ChartCandle[]=[];
		expect(updateChartCandle(empty,12,150_000,60)).toBe(empty);
	});

	it('aggregates updates within a five-minute candle',()=>{
		const fiveMinuteInitial:ChartCandle[]=[{time:300,open:10,high:11,low:9,close:10.5,volume:12}];
		const updated=updateChartCandle(fiveMinuteInitial,12,540_000,300);
		expect(updated).toEqual([{time:300,open:10,high:12,low:9,close:12,volume:12}]);
	});

	it('ignores invalid prices and out-of-order ticks',()=>{
		expect(updateChartCandle(initial,0,180_000)).toBe(initial);
		expect(updateChartCandle(initial,12,119_000)).toBe(initial);
	});
});
