import {NextResponse} from 'next/server';
import {safeSecretEquals} from '@/lib/push-notifications';
import {processDueWalletSchedules} from '@/lib/wallet-operations';

export const runtime='nodejs';
export const dynamic='force-dynamic';
export const maxDuration=60;

export async function GET(request:Request){
	if(!safeSecretEquals(request.headers.get('authorization')?.replace(/^Bearer\s+/i,''),process.env.CRON_SECRET)){
		return NextResponse.json({error:'Unauthorized'},{status:401,headers:{'Cache-Control':'no-store'}});
	}
	try{
		const result=await processDueWalletSchedules(100);
		return NextResponse.json({ok:true,result},{headers:{'Cache-Control':'no-store'}});
	}catch(error){
		const code=error&&typeof error==='object'&&'code'in error&&/^[A-Z0-9_]{2,32}$/.test(String(error.code))
			?String(error.code):error instanceof Error?error.name:'UnknownError';
		console.error(`Internal wallet schedule processing failed (${code}).`);
		return NextResponse.json({error:'Wallet schedule processing is temporarily unavailable.'},{status:503,headers:{'Cache-Control':'no-store'}});
	}
}
