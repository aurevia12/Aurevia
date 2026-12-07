import {NextResponse} from 'next/server';
import {z,ZodError} from 'zod';
import {requireUser} from '@/lib/auth';
import {getServerConfiguration} from '@/lib/config/env';
import {db} from '@/lib/db';
import {isValidE164} from '@/lib/registration-validation';
import {rateLimit} from '@/lib/rate-limit';
import {isSameOriginRequest} from '@/lib/push-notifications';

export const dynamic='force-dynamic';
const privateHeaders={'Cache-Control':'private, no-store'};

const preferencesSchema=z.object({
	emailEnabled:z.boolean().optional(),
	smsEnabled:z.boolean().optional(),
	tradingAlerts:z.boolean().optional(),
	accountAlerts:z.boolean().optional(),
	marketingAnnouncements:z.boolean().optional(),
}).strict().refine(value=>Object.keys(value).length>0);

async function loadPreferences(userId:string){
	const [preferences,user]=await Promise.all([
		db.notificationPreference.upsert({
			where:{userId},
			update:{},
			create:{userId},
			select:{
				emailEnabled:true,smsEnabled:true,tradingAlerts:true,securityAlerts:true,
				accountAlerts:true,marketingAnnouncements:true,
			},
		}),
		db.user.findUnique({where:{id:userId},select:{status:true,phone:true,phoneVerified:true}}),
	]);
	const config=getServerConfiguration();
	return {
		preferences:{...preferences,securityAlerts:true},
		accountStatus:user?.status??null,
		availability:{
			email:config.email.configured,
			sms:config.verification.termiiConfigured&&Boolean(user?.phoneVerified&&user.phone&&isValidE164(user.phone)),
			phoneVerified:Boolean(user?.phoneVerified&&user.phone&&isValidE164(user.phone)),
		},
	};
}

export async function GET(){
	try{
		const user=await requireUser();
		rateLimit(`notification-preferences:${user.id}`,60,60_000);
		const result=await loadPreferences(user.id);
		if(result.accountStatus!=='ACTIVE')return NextResponse.json({error:'This account is unavailable.'},{status:403,headers:privateHeaders});
		return NextResponse.json(result,{headers:privateHeaders});
	}catch(error){
		if(error instanceof Error&&error.message==='UNAUTHORIZED')return NextResponse.json({error:'Unauthorized'},{status:401,headers:privateHeaders});
		if(error instanceof Error&&error.message==='RATE_LIMITED')return NextResponse.json({error:'Too many preference requests. Try again shortly.'},{status:429,headers:privateHeaders});
		console.error('Notification preference load failed.',error instanceof Error?error.name:'UnknownError');
		return NextResponse.json({error:'Unable to load notification preferences.'},{status:500,headers:privateHeaders});
	}
}

export async function PATCH(request:Request){
	try{
		if(!isSameOriginRequest(request))return NextResponse.json({error:'Cross-origin request blocked.'},{status:403,headers:privateHeaders});
		const user=await requireUser();
		rateLimit(`notification-preferences:${user.id}`,30,60_000);
		const input=preferencesSchema.parse(await request.json());
		const account=await db.user.findUnique({where:{id:user.id},select:{status:true,phone:true,phoneVerified:true}});
		if(account?.status!=='ACTIVE')return NextResponse.json({error:'This account is unavailable.'},{status:403,headers:privateHeaders});
		if(input.smsEnabled){
			const termiiEnabled=getServerConfiguration().verification.termiiConfigured;
			if(!termiiEnabled)return NextResponse.json({error:'SMS notifications are not configured on this service.'},{status:503,headers:privateHeaders});
			if(!account.phoneVerified||!account.phone||!isValidE164(account.phone))return NextResponse.json({error:'Verify a valid phone number before enabling SMS notifications.'},{status:409,headers:privateHeaders});
		}
		const preferences=await db.notificationPreference.upsert({
			where:{userId:user.id},
			update:input,
			create:{userId:user.id,...input},
			select:{
				emailEnabled:true,smsEnabled:true,tradingAlerts:true,securityAlerts:true,
				accountAlerts:true,marketingAnnouncements:true,
			},
		});
		return NextResponse.json({ok:true,preferences:{...preferences,securityAlerts:true}},{headers:privateHeaders});
	}catch(error){
		if(error instanceof ZodError)return NextResponse.json({error:'Invalid notification preferences.'},{status:400,headers:privateHeaders});
		if(error instanceof SyntaxError)return NextResponse.json({error:'Notification preference data must be valid JSON.'},{status:400,headers:privateHeaders});
		if(error instanceof Error&&error.message==='UNAUTHORIZED')return NextResponse.json({error:'Unauthorized'},{status:401,headers:privateHeaders});
		if(error instanceof Error&&error.message==='RATE_LIMITED')return NextResponse.json({error:'Too many preference updates. Try again shortly.'},{status:429,headers:privateHeaders});
		console.error('Notification preference update failed.',error instanceof Error?error.name:'UnknownError');
		return NextResponse.json({error:'Unable to update notification preferences.'},{status:500,headers:privateHeaders});
	}
}
