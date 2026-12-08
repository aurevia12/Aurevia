import {NextResponse} from 'next/server';
import {getServerConfiguration} from '@/lib/config/env';
import {probeFreeMarketProviders} from '@/lib/free-market-quotes';

export const dynamic='force-dynamic';
const PUBLIC_MARKET_HEALTH_TIMEOUT_MS=10_000;

/**
 * Public market free-provider health — for ops and e2e smoke tests.
 * GET /api/health/market
 */
export async function GET(){
	const started=performance.now();
	let timeout:ReturnType<typeof setTimeout>|undefined;
	const marketData=getServerConfiguration().marketData;
	const providers=await Promise.race([
		probeFreeMarketProviders({
			binanceApiKey:marketData.binanceApiKey,
			coingeckoApiKey:marketData.coingeckoApiKey,
			coinMarketCapApiKey:marketData.coinMarketCapApiKey,
			massiveApiKey:marketData.massiveApiKey,
			massiveApiBaseUrl:marketData.massiveApiBaseUrl,
			frankfurterApiUrl:marketData.frankfurterApiUrl,
		}),
		new Promise<never>((_,reject)=>{
			timeout=setTimeout(()=>reject(new Error('MARKET_HEALTH_TIMEOUT')),PUBLIC_MARKET_HEALTH_TIMEOUT_MS);
		}),
	]).catch(()=>null).finally(()=>{
		if(timeout!==undefined)clearTimeout(timeout);
	});
	if(!providers){
		return NextResponse.json({
			status:'FAILING',
			checkedAt:new Date().toISOString(),
			durationMs:Math.round(performance.now()-started),
			providers:[],
			message:'Market provider health could not be determined.',
		},{status:503,headers:{'Cache-Control':'no-store'}});
	}
	const configuredProviders=providers.filter(provider=>provider.configured!==false&&provider.status!=='NOT_CONFIGURED');
	const healthyCount=configuredProviders.filter(provider=>provider.status==='HEALTHY').length;
	const availableCount=configuredProviders.filter(provider=>provider.available).length;
	const staleCount=configuredProviders.filter(provider=>provider.status==='STALE').length;
	const status=availableCount===0?'FAILING'
		:healthyCount===configuredProviders.length?'HEALTHY'
			:healthyCount===0&&staleCount>0?'STALE'
				:'DEGRADED';
	return NextResponse.json({
		status,
		checkedAt:new Date().toISOString(),
		durationMs:Math.round(performance.now()-started),
		providers,
		message:`${healthyCount}/${configuredProviders.length} providers healthy; ${staleCount} stale; ${configuredProviders.length-availableCount} failing.`,
	},{
		status:availableCount>0?200:503,
		headers:{'Cache-Control':'no-store'},
	});
}
