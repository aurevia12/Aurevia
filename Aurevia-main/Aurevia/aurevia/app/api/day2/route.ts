import {NextResponse} from 'next/server';
import {OrderSide} from '@prisma/client';
import {z,ZodError} from 'zod';
import {requireUser} from '@/lib/auth';
import {db} from '@/lib/db';
import {jsonSafe} from '@/lib/serializers';
import {MarketDataError} from '@/lib/live-market';
import {isAllowedMutationOrigin} from '@/lib/request-security';
import {distributedRateLimit} from '@/lib/distributed-rate-limit';
import {Day2ServiceError,getDay2Snapshot,placeDay2Order} from '@/lib/day2-service';

export const dynamic='force-dynamic';

const orderSchema=z.object({
	instrumentId:z.string().min(1).max(100),
	side:z.enum(['BUY','SELL']),
	quantity:z.string().trim().min(1).max(32).regex(/^\d+(?:\.\d{1,10})?$/),
}).strict();

function serviceErrorResponse(error:unknown){
	if(error instanceof Day2ServiceError){
		const messages:Record<string,string>={
			INSTRUMENT_UNAVAILABLE:'This instrument is not available for Day2 trading.',
			UNSUPPORTED_SETTLEMENT_CURRENCY:'Day2 currently supports USD-settled instruments only.',
			HISTORY_UNAVAILABLE:'No eligible 48-hour, 1-minute historical dataset is available. No order was placed.',
			HISTORICAL_CANDLE_UNAVAILABLE:'A completed historical candle is missing at the shared replay time. No order was placed.',
			DATASET_INTEGRITY_ERROR:'The stored historical dataset failed its integrity check. No order was placed.',
			SESSION_COMPLETE:'This Day2 replay session has completed. Refresh to join the next session.',
			INSUFFICIENT_DAY2_BALANCE:'The Day2 virtual balance is insufficient for this order, including fees.',
			INSUFFICIENT_DAY2_POSITION:'The sell quantity exceeds the open Day2 position.',
			IDEMPOTENCY_KEY_REUSED:'This request key was already used for a different Day2 order.',
			INVALID_QUANTITY:'Enter a valid positive quantity.',
			INVALID_SIDE:'Only Day2 BUY and SELL market orders are supported.',
			INVALID_INSTRUMENT_FEE:'The instrument fee is not valid for Day2 execution.',
		};
		const status=error.code==='HISTORY_UNAVAILABLE'?503:
			error.code==='DATASET_INTEGRITY_ERROR'?503:
			error.code==='INSTRUMENT_UNAVAILABLE'||error.code==='INVALID_QUANTITY'||error.code==='INVALID_SIDE'?400:409;
		return NextResponse.json({error:messages[error.code]??'The Day2 request could not be completed.'},{status});
	}
	if(error instanceof Error&&error.message==='MINIMUM_ORDER_NOTIONAL'){
		return NextResponse.json({error:'Buy and partial-sell orders must be at least $50 USD at the historical execution price.'},{status:400});
	}
	if(error&&typeof error==='object'&&'code'in error&&String(error.code)==='P2034'){
		return NextResponse.json({error:'The Day2 account changed while placing this order. Retry with the same request key.'},{status:409});
	}
	if(error instanceof Error&&error.message==='RATE_LIMITED'){
		return NextResponse.json({error:'Day2 order requests are temporarily limited. Try again shortly.'},{status:429});
	}
	if(error instanceof MarketDataError){
		return NextResponse.json({error:'Eligible historical market data is temporarily unavailable. No order was placed.'},{status:503});
	}
	console.error('Day2 request failed unexpectedly.',{
		errorType:error instanceof Error?error.name:'UnknownError',
		errorCode:error&&typeof error==='object'&&'code'in error?String(error.code):undefined,
	});
	return NextResponse.json({error:'Unable to complete the Day2 request. No external order was placed.'},{status:503});
}

export async function GET(request:Request){
	try{
		const user=await requireUser();
		const currentUser=await db.user.findUnique({where:{id:user.id},select:{status:true}});
		if(!currentUser||currentUser.status!=='ACTIVE'){
			return NextResponse.json({error:'This account is unavailable.'},{status:403});
		}
		const requestedSymbol=new URL(request.url).searchParams.get('symbol')||undefined;
		if(requestedSymbol&&!/^[A-Z0-9]{1,16}$/i.test(requestedSymbol)){
			return NextResponse.json({error:'Invalid Day2 market symbol.'},{status:400});
		}
		const snapshot=await getDay2Snapshot(user.id,undefined,requestedSymbol);
		return NextResponse.json(jsonSafe(snapshot),{headers:{'Cache-Control':'private, no-store'}});
	}catch(error){
		if(error instanceof Error&&(error.message==='UNAUTHORIZED'||error.message==='FORBIDDEN')){
			return NextResponse.json({error:error.message==='UNAUTHORIZED'?'Unauthorized':'Forbidden'},{status:error.message==='UNAUTHORIZED'?401:403});
		}
		return serviceErrorResponse(error);
	}
}

export async function POST(request:Request){
	try{
		if(!isAllowedMutationOrigin(request)){
			return NextResponse.json({error:'Cross-origin request rejected.'},{status:403});
		}
		const user=await requireUser();
		const currentUser=await db.user.findUnique({where:{id:user.id},select:{status:true,role:true}});
		if(!currentUser||currentUser.status!=='ACTIVE'||currentUser.role!=='USER'){
			return NextResponse.json({error:'This account cannot place Day2 orders.'},{status:403});
		}
		let payload:unknown;
		try{payload=await request.json()}catch{
			return NextResponse.json({error:'Invalid JSON request body.'},{status:400});
		}
		const input=orderSchema.parse(payload);
		const idempotencyKey=request.headers.get('Idempotency-Key')||'';
		if(!/^[a-zA-Z0-9_-]{12,48}$/.test(idempotencyKey)){
			return NextResponse.json({error:'A valid idempotency key is required.'},{status:400});
		}
		await distributedRateLimit(`day2-order-submit:${user.id}`,10,60_000);
		const order=await placeDay2Order({
			userId:user.id,instrumentId:input.instrumentId,
			side:input.side==='BUY'?OrderSide.BUY:OrderSide.SELL,
			quantity:input.quantity,idempotencyKey,
		});
		return NextResponse.json(jsonSafe({mode:'Day2',order}),{status:201,headers:{'Cache-Control':'private, no-store'}});
	}catch(error){
		if(error instanceof ZodError){
			return NextResponse.json({error:error.issues[0]?.message||'Invalid Day2 order.'},{status:400});
		}
		if(error instanceof Error&&(error.message==='UNAUTHORIZED'||error.message==='FORBIDDEN')){
			return NextResponse.json({error:error.message==='UNAUTHORIZED'?'Unauthorized':'Forbidden'},{status:error.message==='UNAUTHORIZED'?401:403});
		}
		return serviceErrorResponse(error);
	}
}
