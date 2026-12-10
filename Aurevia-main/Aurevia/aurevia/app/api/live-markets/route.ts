import {NextResponse} from 'next/server';
import {AVAILABLE_MARKET_ASSETS,getMarketAsset,getMarketAssetForTradingSymbol,MarketDataError,isExternalMarketDataSource} from '@/lib/live-market';
import {getServerConfiguration} from '@/lib/config/env';
import {getAdditionalMarketProviderKeys,getMarketQuoteWithFallback} from '@/lib/market-data-service';

export const dynamic='force-dynamic';
export const revalidate=0;

export async function GET(request:Request){
  const parameters=new URL(request.url).searchParams;
  const requested=(parameters.get('symbols')||'DJI,SPX,NASDAQ,SP100,NDX,DAX,IBEX,NIKKEI,BTC,EURGBP').split(',').map(value=>value.trim().toUpperCase()).filter(Boolean).slice(0,20);
  const assets=[...new Map(requested
    .map(symbol=>getMarketAsset(symbol)||getMarketAssetForTradingSymbol(symbol))
    .filter((asset):asset is NonNullable<typeof asset>=>!!asset)
    .filter(asset=>AVAILABLE_MARKET_ASSETS.some(available=>available.id===asset.id))
    .map(asset=>[asset.id,asset])).values()];
  if(!assets.length)return NextResponse.json({quotes:[],source:'Unavailable',marketDataStatus:'UNAVAILABLE'},{headers:{'Cache-Control':'public, s-maxage=5, stale-while-revalidate=10'}});
  const config=getServerConfiguration();
  const providers=getAdditionalMarketProviderKeys(config.marketData);
  const quotes=await Promise.all(assets.map(async asset=>{
    try{
      const quote=await getMarketQuoteWithFallback(asset,providers);
      return isExternalMarketDataSource(quote.source)&&quote.source!=='Aurevia Internal'&&!quote.isStale
        ?quote
        :{asset,error:'External market quote unavailable.'};
    }catch(error){return {asset,error:error instanceof MarketDataError?error.message:'External market quote unavailable.'}}
  }));
  const sources=[...new Set(quotes.flatMap(quote=>'source'in quote?[quote.source]:[]))];
  const providerQuoteCount=quotes.filter(quote=>'source'in quote&&isExternalMarketDataSource(quote.source)&&quote.isStale===false).length;
  const availableQuoteCount=quotes.filter(quote=>'source'in quote).length;
  const source=sources.length===1?sources[0]:sources.length?`Mixed providers: ${sources.join(', ')}`:'Unavailable';
  const marketDataStatus=providerQuoteCount===assets.length?'AVAILABLE'
    :providerQuoteCount>0?'PARTIAL'
      :availableQuoteCount>0?'STALE':'UNAVAILABLE';
  return NextResponse.json({quotes,source,marketDataStatus}, {headers:{'Cache-Control':'public, s-maxage=5, stale-while-revalidate=10'}});
}