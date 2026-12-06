import {NextResponse} from 'next/server';
import {getMarket} from '@/lib/market';
import {getMarketAssetForTradingSymbol,isExternalMarketDataSource} from '@/lib/live-market';
import {createDemoMarketAsset,createDemoMarketQuote} from '@/lib/demo-market-data';
import {getMarketQuoteWithFallback,getAdditionalMarketProviderKeys} from '@/lib/market-data-service';
import {getServerConfiguration} from '@/lib/config/env';
import {jsonSafe} from '@/lib/serializers';

export const dynamic='force-dynamic';

export async function GET(){
	try{
		const instruments=await getMarket();
		const configuration=getServerConfiguration();
		const providers=getAdditionalMarketProviderKeys(configuration.marketData);
		const market=await Promise.all(instruments.map(async instrument=>{
			const asset=getMarketAssetForTradingSymbol(instrument.symbol);
			const internalPrice=Number(instrument.price);
			const demoAsset=createDemoMarketAsset(asset,instrument);
			const demoQuote=Number.isFinite(internalPrice)&&internalPrice>0?createDemoMarketQuote(demoAsset,internalPrice):undefined;
			if(!asset)return {
				...instrument,
				...(demoQuote?{demoQuote}:{}),
				price:null,
				source:'Unavailable',
				dataMode:'UNAVAILABLE' as const,
				marketStatus:'UNAVAILABLE',
				isStale:true,
				lastUpdatedAt:null,
			};
			try{
				const quote=await getMarketQuoteWithFallback(asset,providers);
				if(!isExternalMarketDataSource(quote.source))throw new Error('External market quote unavailable.');
				return {
					...instrument,
					...(demoQuote?{demoQuote}:{}),
					price:quote.price,
					change:quote.previousClose?quote.change/quote.previousClose:0,
					changePercent:quote.changePercent,
					source:quote.source,
					dataMode:'LIVE' as const,
					marketStatus:quote.isStale?'DELAYED':quote.marketStatus??'UNKNOWN',
					isStale:quote.isStale,
					lastUpdatedAt:quote.updatedAt,
					updatedAt:new Date(quote.updatedAt),
				};
			}catch{
			return {
				...instrument,
				...(demoQuote?{demoQuote}:{}),
				price:null,
				source:'Unavailable',
				dataMode:'UNAVAILABLE' as const,
				marketStatus:'UNAVAILABLE',
				isStale:true,
				lastUpdatedAt:null,
			};
			}
		}));
		return NextResponse.json(jsonSafe(market),{headers:{'Cache-Control':'no-store'}});
	}
	catch(error){
		const code=error&&typeof error==='object'&&'code' in error&&/^[A-Z0-9_]{2,32}$/.test(String(error.code))?String(error.code):error instanceof Error?error.name:'UnknownError';
		console.error(`Market request unavailable (${code}).`);
		return NextResponse.json({error:'Market data is temporarily unavailable.'},{status:503,headers:{'Cache-Control':'no-store'}});
	}
}
