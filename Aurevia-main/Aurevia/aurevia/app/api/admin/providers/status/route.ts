import {NextResponse} from 'next/server';
import {z} from 'zod';
import {requireAdmin} from '@/lib/auth';
import {getMarketAsset,isExternalMarketDataSource,MarketDataError} from '@/lib/live-market';
import {getAdditionalMarketProviderKeys,getMarketHistoryWithFallback} from '@/lib/market-data-service';
import {getServerConfiguration} from '@/lib/config/env';
import {getInternalSimulationHealth} from '@/lib/providers/simulation-health';
import {getMarketProviderReadiness,getRecentMarketProviderAnomalies} from '@/lib/market-data/provider-manager';
import {getTwelveDataStreamHealth} from '@/lib/market-data/twelve-data-stream';
import {probeFreeMarketProviders} from '@/lib/free-market-quotes';
import {getOpenAiConfig,openAiChat} from '@/lib/openai-client';
import {rateLimit} from '@/lib/rate-limit';
import {jsonSafe} from '@/lib/serializers';

export const dynamic='force-dynamic';

type ProviderReadiness=Awaited<ReturnType<typeof getMarketProviderReadiness>>[number];
const diagnosisSchema=z.object({
	summary:z.string().trim().min(1).max(500),
	issues:z.array(z.object({
		providerId:z.string().min(1).max(40),
		category:z.enum(['rate_limit','authentication','subscription','network','invalid_data','history_unavailable','healthy']),
		diagnosis:z.string().trim().min(1).max(180),
		recommendation:z.string().trim().min(1).max(180),
	}).strict()).max(6),
}).strict();

function providerStatus(provider:ProviderReadiness){
	if(provider.status!=='ERROR')return provider;
	const code='errorCode'in provider?provider.errorCode:undefined;
	const status=code==='RATE_LIMITED'?'RATE_LIMITED':
		code==='AUTHENTICATION_FAILED'?'INVALID_CREDENTIALS':
		code==='NETWORK_OR_TIMEOUT'?'DISCONNECTED':
		['SUBSCRIPTION_RESTRICTED','DATA_ENTITLEMENT_RESTRICTED','PLAN_OR_PRODUCT_ENTITLEMENT_REQUIRED','EXCHANGE_AGREEMENT_REQUIRED'].includes(code??'')
			?'CONFIGURATION_REQUIRED':'PROVIDER_ERROR';
	return {...provider,status};
}

async function historicalDataHealth(providers:ReturnType<typeof getAdditionalMarketProviderKeys>){
	const asset=getMarketAsset('AAPL')!;
	try{
		const history=await getMarketHistoryWithFallback(asset,'1d',providers);
		const available=isExternalMarketDataSource(history.source)&&history.candles.length>0;
		return {status:available?history.isStale?'STALE':'AVAILABLE':'UNAVAILABLE',symbol:asset.id,timeframe:'1d',provider:available?history.source:null};
	}catch(error){
		return {
			status:'UNAVAILABLE',
			symbol:asset.id,
			timeframe:'1d',
			provider:null,
			...(error instanceof MarketDataError?{error:error.message}:{}),
		};
	}
}

async function collectProviderStatus(){
		const configuration=getServerConfiguration();
		const providers=getAdditionalMarketProviderKeys(configuration.marketData);
		const [health,providerReadiness,historicalData,freeProviderReadiness]=await Promise.all([
			getInternalSimulationHealth(true),
			getMarketProviderReadiness(providers),
			historicalDataHealth(providers),
			probeFreeMarketProviders(providers),
		]);
		const twelveData=providerReadiness.find(provider=>provider.id==='twelveData');
		const connectedProviders=providerReadiness.filter(provider=>provider.status==='CONNECTED');
		const configuredProviders=providerReadiness.filter(provider=>provider.configured);
		const liveFreeProviders=freeProviderReadiness.filter(provider=>provider.status==='HEALTHY');
		const delayedFreeProviders=freeProviderReadiness.filter(provider=>provider.status==='STALE');
		const stream=getTwelveDataStreamHealth();
		const authenticatedProviders=providerReadiness.filter(provider=>provider.status==='CONNECTED'||provider.status==='STALE_DATA');
		const twelveDataDiagnostics=twelveData&&'lastDataAt'in twelveData?twelveData:null;
		const diagnostics=connectedProviders
			.filter(provider=>'lastDataAt'in provider)
			.sort((left,right)=>Date.parse(('lastSuccessfulRequestAt'in right?right.lastSuccessfulRequestAt:null)||'')-Date.parse(('lastSuccessfulRequestAt'in left?left.lastSuccessfulRequestAt:null)||''))
			[0]??configuredProviders.find(provider=>'errorCode'in provider)??twelveDataDiagnostics;
		const lastDataAt=diagnostics?.lastDataAt??null;
		const lastDataAge=lastDataAt?Date.now()-Date.parse(lastDataAt):null;
		const primaryStatus=twelveData?.status??'NOT_CONFIGURED';
		const primaryQuoteFresh=Boolean(twelveData&&twelveData.status==='CONNECTED'&&'lastDataAt'in twelveData&&
			twelveData.lastDataAt&&Date.now()-Date.parse(twelveData.lastDataAt)<=5*60_000);
		const streamFresh=stream.status==='CONNECTED'&&stream.freshness==='FRESH';
		const alternateFeedAvailable=connectedProviders.some(provider=>provider.id!=='twelveData')||liveFreeProviders.length>0;
		const failoverStatus=primaryQuoteFresh||streamFresh?'PRIMARY_HEALTHY':
			alternateFeedAvailable?'ACTIVE':delayedFreeProviders.length?'DELAYED':'UNAVAILABLE';
		const failedProvider=configuredProviders.find(provider=>provider.status==='ERROR');
		const failedProviderCode=failedProvider&&'errorCode'in failedProvider?failedProvider.errorCode:undefined;
		const dataStatus=connectedProviders.length||liveFreeProviders.length?'CONNECTED':
			delayedFreeProviders.length?'STALE_DATA':
			failedProvider?(failedProviderCode==='RATE_LIMITED'?'RATE_LIMITED':failedProviderCode==='AUTHENTICATION_FAILED'?'INVALID_CREDENTIALS':failedProviderCode==='NETWORK_OR_TIMEOUT'?'DISCONNECTED':['SUBSCRIPTION_RESTRICTED','DATA_ENTITLEMENT_RESTRICTED','PLAN_OR_PRODUCT_ENTITLEMENT_REQUIRED','EXCHANGE_AGREEMENT_REQUIRED'].includes(failedProviderCode??'')?'CONFIGURATION_REQUIRED':'PROVIDER_ERROR'):
			configuredProviders.some(provider=>provider.status==='LICENSE_REVIEW_REQUIRED')?'LICENSE_REVIEW_REQUIRED':primaryStatus;
		const paidCoverage=(assetClass:string,symbol:string)=>providerReadiness
			.filter(provider=>provider.configured&&provider.categories.includes(assetClass))
			.map(provider=>({provider:provider.name,status:provider.status,symbol}));
		const freeCoverage=(sources:string[])=>freeProviderReadiness
			.filter(provider=>sources.includes(provider.source))
			.map(provider=>({provider:provider.source,status:provider.status,symbol:provider.sampleSymbol}));
		const mergeCoverage=(assetClass:string,symbol:string,sources:string[])=>{
			const coverage=new Map<string,{provider:string;status:string;symbol:string}>(
				paidCoverage(assetClass,symbol).map(item=>[item.provider,item]),
			);
			for(const item of freeCoverage(sources))coverage.set(item.provider,item);
			return [...coverage.values()];
		};
		const assetClassCoverage={
			CRYPTO:mergeCoverage('CRYPTO','BTC',['Binance','CoinGecko','CoinMarketCap']),
			FOREX:mergeCoverage('FOREX','EURUSD',['Frankfurter']),
			STOCK:mergeCoverage('STOCK','AAPL',['Massive','Stooq']),
			INDEX:mergeCoverage('INDEX','SPX',['Yahoo Finance']),
		};
		return {
			checkedAt:health.checkedAt,
			internalSimulation:health,
			marketData:{
				provider:'Twelve Data preferred; deterministic external-provider failover',
				status:dataStatus,
				apiAuthenticationStatus:authenticatedProviders.length?'AUTHENTICATED'
					:failedProvider?providerStatus(failedProvider).status
						:configuredProviders.some(provider=>provider.status==='LICENSE_REVIEW_REQUIRED')?'LICENSE_REVIEW_REQUIRED'
						:configuredProviders.length?'NOT_CHECKED':'NOT_CONFIGURED',
				lastSuccessfulRequestAt:diagnostics?.lastSuccessfulRequestAt??null,
				lastDataAt,
				freshness:lastDataAge===null||!Number.isFinite(lastDataAge)?'UNKNOWN':lastDataAge < -5_000?'INVALID':lastDataAge>5*60_000?'STALE':'FRESH',
				rateLimitErrors:diagnostics?.rateLimitErrors??0,
				providerErrors:diagnostics?.providerErrors??0,
				errorCode:!connectedProviders.length&&diagnostics&&'errorCode'in diagnostics?diagnostics.errorCode??null:null,
				capabilities:[...new Set(connectedProviders.flatMap(provider=>provider.capabilities))],
				historicalData,
				providers:providerReadiness.map(providerStatus),
				publicProviders:freeProviderReadiness,
				stream,
				failoverStatus,
				assetClassCoverage,
				anomalies:getRecentMarketProviderAnomalies(),
				usedForOrderExecution:false,
			},
			identity:{status:'ADMIN_REVIEW_ONLY',adminReviewAvailable:'AVAILABLE',externalVerification:'DISABLED'},
		};
}

export async function GET(){
	try{
		await requireAdmin();
		return NextResponse.json(jsonSafe(await collectProviderStatus()),{headers:{'Cache-Control':'private, no-store'}});
	}catch(error){
		const status=error instanceof Error&&error.message==='UNAUTHORIZED'?401:403;
		return NextResponse.json({error:status===401?'Unauthorized':'Forbidden'},{status});
	}
}

export async function POST(){
	try{
		const admin=await requireAdmin();
		rateLimit(`admin-provider-diagnosis:${admin.id}`,5,60_000);
		const {enabled,model}=await getOpenAiConfig();
		if(!enabled)return NextResponse.json({error:'AI diagnostics are not configured.'},{status:503,headers:{'Cache-Control':'private, no-store'}});
		const status=await collectProviderStatus();
		const diagnostics={
			checkedAt:status.checkedAt,
			providers:status.marketData.providers.map(provider=>({
				id:provider.id,name:provider.name,configured:provider.configured,status:provider.status,
				...('errorCode'in provider&&provider.errorCode?{errorCode:provider.errorCode}:{}),
				...('responseTimeMs'in provider&&provider.responseTimeMs!=null?{responseTimeMs:provider.responseTimeMs}:{}),
				...('rateLimitErrors'in provider?{rateLimitErrors:provider.rateLimitErrors}:{}),
			})),
			historicalData:status.marketData.historicalData,
			anomalies:status.marketData.anomalies,
			freshness:status.marketData.freshness,
		};
		const output=await openAiChat([
			{role:'system',content:`You are an advisory-only market-data operations diagnostic assistant.
Return only JSON matching {"summary":"string","issues":[{"providerId":"supplied id or marketData","category":"rate_limit|authentication|subscription|network|invalid_data|history_unavailable|healthy","diagnosis":"string","recommendation":"string"}]}.
Use only supplied diagnostics. Do not invent provider states, prices, candles, events, or causes. Give operational recovery suggestions only; never choose prices, create market data, trigger provider changes, or make trading decisions. State that recommendations are advisory.`},
			{role:'user',content:JSON.stringify(diagnostics)},
		],{temperature:0.1,maxTokens:700,service:'api_configuration_assistance',actorId:admin.id});
		if(!output)return NextResponse.json({error:'AI provider diagnosis is temporarily unavailable.'},{status:502,headers:{'Cache-Control':'private, no-store'}});
		let parsed:unknown;
		try{parsed=JSON.parse(output)}
		catch{return NextResponse.json({error:'AI returned an invalid provider diagnosis.'},{status:502,headers:{'Cache-Control':'private, no-store'}})}
		const result=diagnosisSchema.safeParse(parsed);
		const allowedProviders=new Set([...status.marketData.providers.map(provider=>provider.id),'marketData']);
		if(!result.success||result.data.issues.some(issue=>!allowedProviders.has(issue.providerId))){
			return NextResponse.json({error:'AI returned an unsupported provider diagnosis.'},{status:502,headers:{'Cache-Control':'private, no-store'}});
		}
		return NextResponse.json(jsonSafe({
			diagnosis:result.data,model,generatedAt:new Date().toISOString(),advisoryOnly:true,
		}),{headers:{'Cache-Control':'private, no-store'}});
	}catch(error){
		if(error instanceof Error&&error.message==='UNAUTHORIZED')return NextResponse.json({error:'Unauthorized'},{status:401});
		if(error instanceof Error&&error.message==='FORBIDDEN')return NextResponse.json({error:'Forbidden'},{status:403});
		if(error instanceof Error&&error.message==='RATE_LIMITED')return NextResponse.json({error:'Too many provider diagnosis requests.'},{status:429});
		console.error(`AI provider diagnosis failed (${error instanceof Error?error.name:'UnknownError'}).`);
		return NextResponse.json({error:'AI provider diagnosis is temporarily unavailable.'},{status:503,headers:{'Cache-Control':'private, no-store'}});
	}
}
