import {Day2OrderStatus,Day2ReplayStatus,OrderSide,PositionStatus,Prisma} from '@prisma/client';
import {db} from '@/lib/db';
import {getMarketHistoryWithFallback,getAdditionalMarketProviderKeys} from '@/lib/market-data-service';
import {getMarketAssetForTradingSymbol,MARKET_ASSETS} from '@/lib/live-market';
import {getServerConfiguration} from '@/lib/config/env';
import {assertMinimumUsdNotional} from '@/lib/trading-policy';
import {
	DAY2_CANDLE_INTERVAL_MS,DAY2_SESSION_MINUTES,DAY2_SESSION_SECONDS,DAY2_STARTING_BALANCE,
	countDay2CandleGaps,getDay2ExecutionCandle,getDay2ReplayClock,getLatestCompletedDay2Candle,
	hashDay2Dataset,parseDay2Dataset,type Day2Candle,
} from '@/lib/day2-replay';

export class Day2ServiceError extends Error{
	constructor(readonly code:string){super(code);this.name='Day2ServiceError'}
}

async function getDay2DatabaseTime(){
	const [row]=await db.$queryRaw<{now:Date}[]>`SELECT statement_timestamp() AS "now"`;
	if(!row||!(row.now instanceof Date)||!Number.isFinite(row.now.getTime())){
		throw new Error('DAY2_DATABASE_TIME_UNAVAILABLE');
	}
	return row.now;
}

function isPrismaCode(error:unknown,code:string){
	return !!error&&typeof error==='object'&&'code'in error&&error.code===code;
}

function newHistoricalWindow(now:Date){
	const end=new Date(Math.floor(now.getTime()/DAY2_CANDLE_INTERVAL_MS)*DAY2_CANDLE_INTERVAL_MS);
	const start=new Date(end.getTime()-DAY2_SESSION_MINUTES*DAY2_CANDLE_INTERVAL_MS);
	return {start,end};
}

export async function getCurrentDay2Session(now=new Date()){
	const current=await db.day2ReplayControl.findUnique({
		where:{id:1},include:{currentSession:true},
	});
	if(current?.currentSession&&current.currentSession.status!==Day2ReplayStatus.COMPLETED&&
		!getDay2ReplayClock(current.currentSession,now).isComplete){
		return current.currentSession;
	}
	for(let attempt=0;attempt<3;attempt++){
		try{
			return await db.$transaction(async tx=>{
				await tx.day2ReplayControl.upsert({
					where:{id:1},
					update:{},
					create:{id:1,updatedAt:now},
				});
				await tx.$queryRaw`SELECT "id" FROM "Day2ReplayControl" WHERE "id" = 1 FOR UPDATE`;
				const control=await tx.day2ReplayControl.findUniqueOrThrow({where:{id:1}});
				const active=control.currentSessionId
					?await tx.day2ReplaySession.findUnique({where:{id:control.currentSessionId}})
					:null;
				if(active&&active.status!==Day2ReplayStatus.COMPLETED){
					const clock=getDay2ReplayClock(active,now);
					if(!clock.isComplete)return active;
					await tx.day2ReplaySession.update({
						where:{id:active.id},data:{status:Day2ReplayStatus.COMPLETED,completedAt:now},
					});
				}
				const {start,end}=newHistoricalWindow(now);
				const session=await tx.day2ReplaySession.create({
					data:{
						historicalStartAt:start,historicalEndAt:end,replayStartedAt:now,status:Day2ReplayStatus.RUNNING,
					},
				});
				await tx.day2ReplayControl.update({
					where:{id:1},data:{currentSessionId:session.id,updatedAt:now},
				});
				return session;
			},{isolationLevel:Prisma.TransactionIsolationLevel.Serializable,maxWait:5_000,timeout:15_000});
		}catch(error){
			if(!isPrismaCode(error,'P2034')||attempt===2)throw error;
		}
	}
	throw new Error('DAY2_SESSION_LOCK_FAILED');
}

function validatedDataset(row:{
	candles:Prisma.JsonValue;
	datasetHash:string;
}){
	const candles=parseDay2Dataset(row.candles,row.datasetHash);
	if(!candles)throw new Day2ServiceError('DATASET_INTEGRITY_ERROR');
	return candles;
}

export async function getOrCreateDay2Dataset(
	session:Awaited<ReturnType<typeof getCurrentDay2Session>>,
	instrument:{id:string;symbol:string;quoteAsset:string;enabled:boolean;takerFee:Prisma.Decimal},
){
	if(!instrument.enabled)throw new Day2ServiceError('INSTRUMENT_UNAVAILABLE');
	if(instrument.quoteAsset.toUpperCase()!=='USD')throw new Day2ServiceError('UNSUPPORTED_SETTLEMENT_CURRENCY');
	const asset=getMarketAssetForTradingSymbol(instrument.symbol);
	if(!asset)throw new Day2ServiceError('INSTRUMENT_UNAVAILABLE');
	const unique={sessionId_instrumentId:{sessionId:session.id,instrumentId:instrument.id}};
	const existing=await db.day2MarketDataset.findUnique({where:unique});
	if(existing)return {dataset:existing,candles:validatedDataset(existing)};

	const configuration=getServerConfiguration();
	const providers=getAdditionalMarketProviderKeys(configuration.marketData);
	const history=await getMarketHistoryWithFallback(asset,'1m',providers,{
		start:session.historicalStartAt,end:session.historicalEndAt,completedOnly:true,
	});
	if(history.isStale||history.timeframe!=='1m'||history.candles.length<60){
		throw new Day2ServiceError('HISTORY_UNAVAILABLE');
	}
	const retrievedAt=new Date();
	const candles:Day2Candle[]=history.candles.map(candle=>({
		...candle,
		providerTimestamp:new Date(candle.time*1_000).toISOString(),
		retrievedAt:retrievedAt.toISOString(),
	}));
	const hash=hashDay2Dataset(candles);
	const data={
		sessionId:session.id,instrumentId:instrument.id,symbol:instrument.symbol,assetType:asset.type,
		currency:instrument.quoteAsset.toUpperCase(),source:history.source,exchange:history.exchange,
		takerFee:instrument.takerFee,
		historicalStartAt:session.historicalStartAt,historicalEndAt:session.historicalEndAt,
		retrievedAt,firstCandleAt:new Date(candles[0].time*1_000),
		lastCandleAt:new Date(candles[candles.length-1].time*1_000),
		candleCount:candles.length,gapCount:countDay2CandleGaps(candles),datasetHash:hash,
		candles:candles as unknown as Prisma.InputJsonValue,
	};
	try{
		const dataset=await db.day2MarketDataset.create({data});
		return {dataset,candles};
	}catch(error){
		if(!isPrismaCode(error,'P2002'))throw error;
		const concurrentlyCreated=await db.day2MarketDataset.findUnique({where:unique});
		if(!concurrentlyCreated)throw error;
		return {dataset:concurrentlyCreated,candles:validatedDataset(concurrentlyCreated)};
	}
}

export async function getDay2Catalogue(){
	const instruments=await db.instrument.findMany({
		where:{enabled:true,quoteAsset:'USD'},
		select:{id:true,symbol:true,name:true,baseAsset:true,quoteAsset:true,takerFee:true,enabled:true},
		orderBy:{symbol:'asc'},
	});
	return MARKET_ASSETS.map(asset=>{
		const instrument=instruments.find(item=>getMarketAssetForTradingSymbol(item.symbol)?.id===asset.id);
		return {
			...asset,
			instrumentId:instrument?.id??null,
			displaySymbol:instrument?.symbol??asset.ticker,
			takerFee:instrument?.takerFee.toString()??null,
			settlementCurrency:instrument?.quoteAsset??asset.currency,
			available:Boolean(instrument),
		};
	});
}

export async function getDay2Snapshot(userId:string,now?:Date,requestedSymbol?:string){
	const serverNow=now??await getDay2DatabaseTime();
	const session=await getCurrentDay2Session(serverNow);
	const clock=getDay2ReplayClock(session,serverNow);
	const account=await db.day2Account.upsert({
		where:{userId_sessionId:{userId,sessionId:session.id}},
		update:{},
		create:{
			userId,sessionId:session.id,startingBalance:new Prisma.Decimal(DAY2_STARTING_BALANCE),
			cashBalance:new Prisma.Decimal(DAY2_STARTING_BALANCE),updatedAt:serverNow,
		},
	});
	const [catalogue,positions,orders,realized] = await Promise.all([
		getDay2Catalogue(),
		db.day2Position.findMany({
			where:{userId,sessionId:session.id,status:PositionStatus.OPEN},
			include:{instrument:true,dataset:true},
			orderBy:{openedAt:'desc'},
		}),
		db.day2Order.findMany({
			where:{userId},include:{instrument:true},orderBy:{createdAt:'desc'},take:100,
		}),
		db.day2Order.aggregate({
			where:{userId,sessionId:session.id,side:OrderSide.SELL},_sum:{realizedPnl:true},
		}),
	]);
	const markedPositions=positions.map(position=>{
		const candles=validatedDataset(position.dataset);
		const candle=getLatestCompletedDay2Candle(candles,clock.replayAt);
		if(!candle)return {
			id:position.id,symbol:position.instrument.symbol,side:'BUY',quantity:position.quantity.toString(),
			entryPrice:position.entryPrice.toString(),entryFeesRemaining:position.entryFeesRemaining.toString(),
			markPrice:null,markTimestamp:null,marketValue:null,unrealizedPnl:null,
			realizedPnl:position.realizedPnl.toString(),dataSource:position.dataset.source,status:'OPEN',
		};
		const quantity=position.quantity;
		const markPrice=new Prisma.Decimal(candle.close);
		const markValue=quantity.mul(markPrice);
		const estimatedExitFee=markValue.mul(position.dataset.takerFee).toDecimalPlaces(10,Prisma.Decimal.ROUND_HALF_UP);
		const unrealized=markPrice.minus(position.entryPrice).mul(quantity)
			.minus(position.entryFeesRemaining).minus(estimatedExitFee);
		return {
			id:position.id,symbol:position.instrument.symbol,side:'BUY',quantity:quantity.toString(),
			entryPrice:position.entryPrice.toString(),entryFeesRemaining:position.entryFeesRemaining.toString(),
			markPrice:markPrice.toString(),markTimestamp:new Date(candle.time*1_000+DAY2_CANDLE_INTERVAL_MS).toISOString(),
			marketValue:markValue.toString(),estimatedExitFee:estimatedExitFee.toString(),
			unrealizedPnl:unrealized.toString(),realizedPnl:position.realizedPnl.toString(),
			dataSource:position.dataset.source,status:'OPEN',
		};
	});
	const unknownMark=markedPositions.some(position=>position.unrealizedPnl===null);
	const totalUnrealized=unknownMark?null:markedPositions.reduce(
		(sum,position)=>sum.plus(position.unrealizedPnl??0),new Prisma.Decimal(0),
	);
	const totalValue=unknownMark?null:markedPositions.reduce(
		(sum,position)=>sum.plus(position.marketValue??0),new Prisma.Decimal(0),
	);
	let requestedDataset:Record<string,unknown>|null=null;
	if(requestedSymbol){
		const asset=MARKET_ASSETS.find(item=>item.id===requestedSymbol.toUpperCase());
		const listed=asset&&catalogue.find(item=>item.id===asset.id);
		if(!asset||!listed?.instrumentId){
			requestedDataset={symbol:requestedSymbol.toUpperCase(),status:'UNAVAILABLE',reason:'INSTRUMENT_UNAVAILABLE'};
		}else{
			try{
				const instrument=await instrumentsForDay2(catalogue,listed.instrumentId);
				if(!instrument)throw new Day2ServiceError('INSTRUMENT_UNAVAILABLE');
				const {dataset}=await getOrCreateDay2Dataset(session,instrument);
				requestedDataset={
					symbol:asset.id,status:'AVAILABLE',source:dataset.source,
					firstCandleAt:dataset.firstCandleAt.toISOString(),lastCandleAt:dataset.lastCandleAt.toISOString(),
					retrievedAt:dataset.retrievedAt.toISOString(),candleCount:dataset.candleCount,gapCount:dataset.gapCount,
					historicalStartAt:dataset.historicalStartAt.toISOString(),historicalEndAt:dataset.historicalEndAt.toISOString(),
				};
			}catch(error){
				requestedDataset={
					symbol:asset.id,status:'UNAVAILABLE',
					reason:error instanceof Day2ServiceError?error.code:
						error instanceof Error&&error.name==='MarketDataError'?'HISTORY_UNAVAILABLE':'PROVIDER_UNAVAILABLE',
				};
			}
		}
	}
	return {
		mode:'Day2',
		serverTime:serverNow.toISOString(),
		session:{
			id:session.id,status:clock.isComplete?Day2ReplayStatus.COMPLETED:session.status,
			historicalStartAt:session.historicalStartAt.toISOString(),
			historicalEndAt:session.historicalEndAt.toISOString(),
			replayAt:clock.replayAt.toISOString(),replayStartedAt:session.replayStartedAt?.toISOString()??null,
			elapsedSeconds:clock.elapsedSeconds,elapsedMinutes:clock.elapsedMinutes,
			durationSeconds:DAY2_SESSION_SECONDS,progressPercent:clock.progressPercent,
		},
		account:{
			currency:'USD',startingBalance:account.startingBalance.toString(),cashBalance:account.cashBalance.toString(),
			marketValue:totalValue?.toString()??null,totalEquity:totalValue?.plus(account.cashBalance).toString()??null,
			realizedPnl:(realized._sum.realizedPnl??new Prisma.Decimal(0)).toString(),
			unrealizedPnl:totalUnrealized?.toString()??null,
		},
		assets:catalogue,
		positions:markedPositions,
		orders:orders.map(order=>({
			id:order.id,symbol:order.instrument.symbol,side:order.side,status:order.status,
			quantity:order.quantity.toString(),fillPrice:order.fillPrice.toString(),fee:order.fee.toString(),
			allocatedEntryFees:order.allocatedEntryFees.toString(),realizedPnl:order.realizedPnl.toString(),
			percentageReturn:order.percentageReturn?.toString()??null,
			candleOpenedAt:order.candleOpenedAt.toISOString(),historicalAt:order.historicalAt.toISOString(),
			dataSource:order.dataSource,createdAt:order.createdAt.toISOString(),sessionId:order.sessionId,
		})),
		...(requestedDataset?{selectedAssetData:requestedDataset}:{}),
	};
}

function instrumentsForDay2(
	catalogue:Awaited<ReturnType<typeof getDay2Catalogue>>,
	instrumentId:string,
){
	const item=catalogue.find(asset=>asset.instrumentId===instrumentId);
	if(!item)return null;
	return db.instrument.findFirst({
		where:{id:instrumentId,enabled:true},
		select:{id:true,symbol:true,quoteAsset:true,enabled:true,takerFee:true},
	});
}

export async function placeDay2Order(input:{
	userId:string;
	instrumentId:string;
	side:OrderSide;
	quantity:string;
	idempotencyKey:string;
	now?:Date;
}){
	const now=input.now??await getDay2DatabaseTime();
	const session=await getCurrentDay2Session(now);
	const instrument=await db.instrument.findFirst({
		where:{id:input.instrumentId,enabled:true},
		select:{id:true,symbol:true,quoteAsset:true,enabled:true,takerFee:true,baseAsset:true,tickSize:true},
	});
	if(!instrument)throw new Day2ServiceError('INSTRUMENT_UNAVAILABLE');
	if(instrument.quoteAsset.toUpperCase()!=='USD')throw new Day2ServiceError('UNSUPPORTED_SETTLEMENT_CURRENCY');
	const {dataset,candles}=await getOrCreateDay2Dataset(session,instrument);
	const quantity=new Prisma.Decimal(input.quantity);
	if(!quantity.isFinite()||quantity.lte(0)||quantity.gt(1_000_000_000))throw new Day2ServiceError('INVALID_QUANTITY');
	if(!dataset.takerFee.isFinite()||dataset.takerFee.lt(0)||dataset.takerFee.gte(1)){
		throw new Day2ServiceError('INVALID_INSTRUMENT_FEE');
	}
	if(!['BUY','SELL'].includes(input.side))throw new Day2ServiceError('INVALID_SIDE');
	const idempotencyKey=`${input.userId}:${input.idempotencyKey}`;
	const duplicate=await db.day2Order.findUnique({where:{idempotencyKey},include:{instrument:true}});
	if(duplicate){
		if(duplicate.instrumentId!==instrument.id||duplicate.side!==input.side||!duplicate.quantity.equals(quantity)){
			throw new Day2ServiceError('IDEMPOTENCY_KEY_REUSED');
		}
		return duplicate;
	}
	const transactionNow=input.now??await getDay2DatabaseTime();

	try{
		return await db.$transaction(async tx=>{
			const alreadyPlaced=await tx.day2Order.findUnique({where:{idempotencyKey},include:{instrument:true}});
			if(alreadyPlaced){
				if(alreadyPlaced.instrumentId!==instrument.id||alreadyPlaced.side!==input.side||!alreadyPlaced.quantity.equals(quantity)){
					throw new Day2ServiceError('IDEMPOTENCY_KEY_REUSED');
				}
				return alreadyPlaced;
			}
			const currentSession=await tx.day2ReplaySession.findUniqueOrThrow({where:{id:session.id}});
			const clock=getDay2ReplayClock(currentSession,transactionNow);
			if(clock.isComplete)throw new Day2ServiceError('SESSION_COMPLETE');
			const candle=getDay2ExecutionCandle(candles,clock.replayAt);
			if(!candle)throw new Day2ServiceError('HISTORICAL_CANDLE_UNAVAILABLE');
			const fillPrice=new Prisma.Decimal(candle.close).toDecimalPlaces(10,Prisma.Decimal.ROUND_HALF_UP);
			const notional=quantity.mul(fillPrice).toDecimalPlaces(10,Prisma.Decimal.ROUND_HALF_UP);
			const feeRate=dataset.takerFee;
			const fee=notional.mul(feeRate).toDecimalPlaces(10,Prisma.Decimal.ROUND_HALF_UP);
			if(input.side===OrderSide.BUY)assertMinimumUsdNotional(quantity,fillPrice);
			const account=await tx.day2Account.upsert({
				where:{userId_sessionId:{userId:input.userId,sessionId:session.id}},
				update:{},
				create:{
					userId:input.userId,sessionId:session.id,
					startingBalance:new Prisma.Decimal(DAY2_STARTING_BALANCE),
					cashBalance:new Prisma.Decimal(DAY2_STARTING_BALANCE),updatedAt:transactionNow,
				},
			});
			await tx.$queryRaw`SELECT "id" FROM "Day2Account" WHERE "id" = ${account.id} FOR UPDATE`;
			const lockedAccount=await tx.day2Account.findUniqueOrThrow({where:{id:account.id}});
			const existing=await tx.day2Position.findFirst({
				where:{userId:input.userId,sessionId:session.id,instrumentId:instrument.id,status:PositionStatus.OPEN},
			});
			let allocatedEntryFees=new Prisma.Decimal(0);
			let realizedPnl=new Prisma.Decimal(0);
			let percentageReturn:Prisma.Decimal|null=null;
			let positionId:string|undefined;
			if(input.side===OrderSide.BUY){
				const cost=notional.plus(fee);
				if(lockedAccount.cashBalance.lt(cost))throw new Day2ServiceError('INSUFFICIENT_DAY2_BALANCE');
				await tx.day2Account.update({where:{id:account.id},data:{cashBalance:{decrement:cost}}});
				if(existing){
					const total=existing.quantity.plus(quantity);
					const average=existing.entryPrice.mul(existing.quantity).plus(fillPrice.mul(quantity)).div(total)
						.toDecimalPlaces(10,Prisma.Decimal.ROUND_HALF_UP);
					await tx.day2Position.update({
						where:{id:existing.id},
						data:{
							quantity:total,entryPrice:average,entryFeesRemaining:{increment:fee},
							updatedAt:transactionNow,
						},
					});
					positionId=existing.id;
				}else{
					const position=await tx.day2Position.create({
						data:{
							userId:input.userId,sessionId:session.id,datasetId:dataset.id,instrumentId:instrument.id,
							quantity,entryPrice:fillPrice,entryFeesRemaining:fee,openedAt:new Date(candle.time*1_000),
							updatedAt:transactionNow,
						},
					});
					positionId=position.id;
				}
			}else{
				if(!existing||quantity.gt(existing.quantity))throw new Day2ServiceError('INSUFFICIENT_DAY2_POSITION');
				if(quantity.lt(existing.quantity))assertMinimumUsdNotional(quantity,fillPrice);
				allocatedEntryFees=quantity.eq(existing.quantity)
					?existing.entryFeesRemaining
					:existing.entryFeesRemaining.mul(quantity).div(existing.quantity).toDecimalPlaces(10,Prisma.Decimal.ROUND_HALF_UP);
				realizedPnl=fillPrice.minus(existing.entryPrice).mul(quantity).minus(fee).minus(allocatedEntryFees)
					.toDecimalPlaces(10,Prisma.Decimal.ROUND_HALF_UP);
				const invested=existing.entryPrice.mul(quantity).plus(allocatedEntryFees);
				percentageReturn=invested.gt(0)?realizedPnl.div(invested).mul(100).toDecimalPlaces(8,Prisma.Decimal.ROUND_HALF_UP):null;
				await tx.day2Account.update({
					where:{id:account.id},data:{cashBalance:{increment:notional.minus(fee)}},
				});
				const remaining=existing.quantity.minus(quantity);
				await tx.day2Position.update({
					where:{id:existing.id},
					data:remaining.isZero()?{
						quantity:0,status:PositionStatus.CLOSED,closedAt:new Date(candle.time*1_000),
						entryFeesRemaining:0,realizedPnl:{increment:realizedPnl},updatedAt:transactionNow,
					}:{
						quantity:remaining,entryFeesRemaining:existing.entryFeesRemaining.minus(allocatedEntryFees),
						realizedPnl:{increment:realizedPnl},updatedAt:transactionNow,
					},
				});
				positionId=existing.id;
			}
			const order=await tx.day2Order.create({
				data:{
					userId:input.userId,sessionId:session.id,datasetId:dataset.id,instrumentId:instrument.id,
					side:input.side,status:Day2OrderStatus.FILLED,quantity,fillPrice,fee,allocatedEntryFees,
					realizedPnl,percentageReturn,candleOpenedAt:new Date(candle.time*1_000),
					historicalAt:new Date((candle.time*1_000)+DAY2_CANDLE_INTERVAL_MS),
					dataSource:dataset.source,idempotencyKey,createdAt:transactionNow,
				},
				include:{instrument:true},
			});
			await tx.auditLog.create({
				data:{
					actorId:input.userId,action:`DAY2_ORDER_${input.side}_FILLED`,entity:'DAY2_ORDER',entityId:order.id,
					metadata:{
						mode:'Day2',historicalReplay:true,sessionId:session.id,datasetId:dataset.id,
						datasetHash:dataset.datasetHash,instrument:instrument.symbol,side:input.side,
						quantity:quantity.toString(),fillPrice:fillPrice.toString(),fee:fee.toString(),
						allocatedEntryFees:allocatedEntryFees.toString(),realizedPnl:realizedPnl.toString(),
						candleOpenedAt:order.candleOpenedAt.toISOString(),historicalAt:order.historicalAt.toISOString(),
						dataSource:dataset.source,positionId:positionId??null,externalExecution:false,
					},
				},
			});
			return order;
		},{isolationLevel:Prisma.TransactionIsolationLevel.Serializable,maxWait:5_000,timeout:15_000});
	}catch(error){
		if(isPrismaCode(error,'P2002')){
			const existingOrder=await db.day2Order.findUnique({where:{idempotencyKey},include:{instrument:true}});
			if(existingOrder&&existingOrder.instrumentId===instrument.id&&existingOrder.side===input.side&&existingOrder.quantity.equals(quantity)){
				return existingOrder;
			}
		}
		throw error;
	}
}
