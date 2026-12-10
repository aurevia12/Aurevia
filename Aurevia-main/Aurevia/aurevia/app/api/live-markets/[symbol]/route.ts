import {NextResponse} from 'next/server';
import {AVAILABLE_MARKET_ASSETS,getMarketAsset, getMarketAssetForTradingSymbol,isExternalMarketDataSource,MarketDataError,TIMEFRAMES,type MarketHistoryDiagnostics,type TimeframeId} from '@/lib/live-market';
import {getServerConfiguration} from '@/lib/config/env';
import {getAdditionalMarketProviderKeys,getMarketHistoryWithFallback} from '@/lib/market-data-service';

export const dynamic='force-dynamic';
export const revalidate=0;

export async function GET(request:Request,{params}:{params:Promise<{symbol:string}>}){
  const {symbol}=await params;
  const requestedSymbol=decodeURIComponent(symbol);
  const asset=getMarketAsset(requestedSymbol)||getMarketAssetForTradingSymbol(requestedSymbol);
  if(!asset)return NextResponse.json({error:'Unsupported market symbol.'},{status:404});
  if(!AVAILABLE_MARKET_ASSETS.some(available=>available.id===asset.id))return NextResponse.json({error:'This market symbol is unavailable because no provider is configured for it.'},{status:404});
  const requested=new URL(request.url).searchParams.get('timeframe')||'1m';
  if(!TIMEFRAMES.some(timeframe=>timeframe.id===requested))return NextResponse.json({error:'Unsupported timeframe.'},{status:400});
  try{
    const config=getServerConfiguration();
    const history=await getMarketHistoryWithFallback(asset,requested as TimeframeId,getAdditionalMarketProviderKeys(config.marketData));
    if(!history.candles.length||!isExternalMarketDataSource(history.source)||history.source==='Aurevia Internal'||history.isStale){
      throw new MarketDataError('External historical candles are unavailable.',503);
    }
    return NextResponse.json(history,{headers:{
      'Cache-Control':history.isStale?'private, no-store':'public, s-maxage=15, stale-while-revalidate=30',
    }});
  }catch(error){
    const diagnostics=error instanceof MarketDataError?error.diagnostics:undefined;
    return NextResponse.json({
      symbol:asset.id,
      interval:TIMEFRAMES.find(timeframe=>timeframe.id===requested)?.interval||'1m',
      candles:[],
      quote:null,
      source:'Unavailable',
      error:historyFailureMessage(diagnostics),
      code:'MARKET_HISTORY_UNAVAILABLE',
      ...(diagnostics?{diagnostics}:{}),
    },{status:503,headers:{'Cache-Control':'private, no-store'}});
  }
}

function historyFailureMessage(diagnostics?:MarketHistoryDiagnostics){
	const failures=Object.values(diagnostics?.providers??{}).filter(item=>item?.status==='failed');
	if(failures.some(item=>item?.httpStatus===401||item?.httpStatus===403)){
		return 'External historical market data is unavailable because a configured provider rejected access. Please contact support.';
	}
	if(failures.some(item=>item?.reason==='rate_limited')){
		return 'External historical market data is temporarily rate-limited. Please try again shortly.';
	}
	if(failures.length&&failures.every(item=>item?.reason==='no_data')){
		return 'No external historical candles are available from the configured providers for this symbol and timeframe.';
	}
	return 'External historical market data is temporarily unavailable. Please try again shortly.';
}