import {NextResponse} from 'next/server';
import {requireUser} from '@/lib/auth';
import {db} from '@/lib/db';
import {jsonSafe} from '@/lib/serializers';
import {getServerConfiguration} from '@/lib/config/env';
import {getAdditionalMarketProviderKeys,getMarketQuoteWithFallback} from '@/lib/market-data-service';
import {getMarketAssetForTradingSymbol,isExternalMarketDataSource,MarketDataError,type MarketQuote} from '@/lib/live-market';
import {getFreeMarketTopOfBook} from '@/lib/free-market-quotes';

export async function GET(req:Request){
  try{
    const user=await requireUser();
    const activeUser=await db.user.findUnique({where:{id:user.id},select:{accountMode:true,status:true}});
    if(!activeUser||activeUser.status!=='ACTIVE')return NextResponse.json({error:'This account is unavailable.'},{status:403});
    const id=new URL(req.url).searchParams.get('instrumentId');
    if(!id)return NextResponse.json({error:'instrumentId is required'},{status:400});
    const instrument=await db.instrument.findUnique({where:{id}});
    if(!instrument)return NextResponse.json({error:'Instrument not found'},{status:404});

    const asset=getMarketAssetForTradingSymbol(instrument.symbol);
    if(!asset)return NextResponse.json({error:'No provider market data is configured for this instrument.'},{status:404});
    const configuration=getServerConfiguration();
    const providers=getAdditionalMarketProviderKeys(configuration.marketData);
    const [topOfBookResult,quoteResult]=await Promise.allSettled([
      getFreeMarketTopOfBook(asset,providers),
      getMarketQuoteWithFallback(asset,providers),
    ]);
    const topOfBook=topOfBookResult.status==='fulfilled'?topOfBookResult.value:null;
    if(topOfBookResult.status==='rejected'){
      console.warn('Provider top-of-book unavailable; checking the live quote for bid and ask.',topOfBookResult.reason instanceof Error?topOfBookResult.reason.name:'UnknownError');
    }
    let quote:MarketQuote|null=null;
    if(quoteResult.status==='fulfilled'){
      quote=quoteResult.value;
    }else{
      const error=quoteResult.reason;
      if(!topOfBook)throw error;
      console.warn('Last-trade quote unavailable; returning the validated provider top-of-book.',error instanceof Error?error.name:'UnknownError');
    }
    const age=quote?Date.now()-Date.parse(quote.updatedAt):Infinity;
    const quoteIsFresh=!!quote&&isExternalMarketDataSource(quote.source)&&!quote.isStale&&age<=30_000&&age>= -5_000;
    const bookAge=topOfBook?Date.now()-Date.parse(topOfBook.updatedAt):Infinity;
    const bookIsFresh=!!topOfBook&&!topOfBook.isStale&&bookAge<=30_000&&bookAge>= -5_000;
    if(bookIsFresh&&topOfBook){
      return NextResponse.json(jsonSafe({
        kind:'TOP_OF_BOOK',symbol:instrument.symbol,last:quoteIsFresh&&quote?quote.price:null,
        bid:topOfBook.bid,ask:topOfBook.ask,spread:topOfBook.ask-topOfBook.bid,source:topOfBook.source,
        quoteSource:quoteIsFresh&&quote?quote.source:null,updatedAt:topOfBook.updatedAt,timestampKind:topOfBook.timestampKind,
        change:quoteIsFresh&&quote?quote.change:null,
        changePercent:quoteIsFresh&&quote?quote.changePercent:null,
        marketStatus:quote?.marketStatus??(asset.type==='CRYPTO'?'OPEN':'UNKNOWN'),depthAvailable:false,
      }),{headers:{'Cache-Control':'private, no-store'}});
    }
    if(!quoteIsFresh||!quote){
      return NextResponse.json({error:'A fresh market quote is unavailable.'},{status:503,headers:{'Cache-Control':'private, no-store'}});
    }
    const rawBid=quote&&typeof quote.bid==='number'&&Number.isFinite(quote.bid)&&quote.bid>0?quote.bid:null;
    const rawAsk=quote&&typeof quote.ask==='number'&&Number.isFinite(quote.ask)&&quote.ask>0?quote.ask:null;
    const crossed=rawBid!==null&&rawAsk!==null&&rawBid>rawAsk;
    const bid=crossed?null:rawBid;
    const ask=crossed?null:rawAsk;
    return NextResponse.json(jsonSafe({
      kind:'TOP_OF_BOOK',symbol:instrument.symbol,last:quote.price,bid,ask,
      spread:bid!==null&&ask!==null?ask-bid:null,source:bid!==null||ask!==null?quote.source:null,quoteSource:quote.source,updatedAt:quote.updatedAt,
      change:quote.change,changePercent:quote.changePercent,
      marketStatus:quote.marketStatus??(asset.type==='CRYPTO'?'OPEN':'UNKNOWN'),
      depthAvailable:false,
      ...(!bid||!ask?{error:'Live bid and ask are unavailable from the active provider. No synthetic order-book prices are shown.'}:{}),
    }),{headers:{'Cache-Control':'private, no-store'}});
  }catch(error){
    if(error instanceof Error&&error.message==='UNAUTHORIZED')return NextResponse.json({error:'Unauthorized'},{status:401});
    console.warn('Unable to load mode-scoped market quotes.',error instanceof Error?error.name:'UnknownError');
    const status=error instanceof MarketDataError?error.status:502;
    return NextResponse.json({error:'Market quotes are temporarily unavailable.'},{status,headers:{'Cache-Control':'private, no-store'}});
  }
}
