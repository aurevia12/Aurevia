import {NextResponse} from 'next/server';
import QRCode from 'qrcode';
import {requireUser} from '@/lib/auth';
import {db} from '@/lib/db';
import {normalizeCryptoAsset,normalizeCryptoNetwork} from '@/lib/crypto-deposit';

export async function GET(request:Request){
	try{
		const user=await requireUser();
		const current=await db.user.findUnique({where:{id:user.id},select:{accountMode:true,status:true,depositEnabled:true}});
		if(!current||current.status!=='ACTIVE')return NextResponse.json({error:'Wallet account is unavailable.'},{status:403});
		if(current.accountMode==='DEMO'||!current.depositEnabled)return NextResponse.json({error:'Crypto deposit submissions are available in the enabled REAL account only.'},{status:403});
		const url=new URL(request.url);
		const asset=normalizeCryptoAsset(url.searchParams.get('asset')||'');
		const network=normalizeCryptoNetwork(url.searchParams.get('network')||'');
		if(!asset||!network)return NextResponse.json({error:'Choose a supported cryptocurrency and network.'},{status:400});
		const addresses=await db.cryptoDepositAddress.findMany({where:{asset,network,status:'ACTIVE'},orderBy:[{displayName:'asc'},{createdAt:'asc'}],select:{id:true,asset:true,network:true,address:true,memo:true,displayName:true,instructions:true,minimumAmount:true,requiredConfirmations:true,uniqueMemoRequired:true,createdAt:true}});
		const withQr=await Promise.all(addresses.map(async address=>({
			...address,
			qrDataUrl:await QRCode.toDataURL(address.address,{errorCorrectionLevel:'M',margin:1,width:220}),
		})));
		return NextResponse.json({accountMode:'REAL',asset,network,addresses:withQr},{headers:{'Cache-Control':'private, no-store'}});
	}catch(error){
		if(error instanceof Error&&error.message==='UNAUTHORIZED')return NextResponse.json({error:'Unauthorized'},{status:401});
		return NextResponse.json({error:'Forbidden'},{status:403});
	}
}
