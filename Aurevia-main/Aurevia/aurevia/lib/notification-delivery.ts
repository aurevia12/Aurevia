import {NotificationDeliveryChannel,NotificationDeliveryStatus,NotificationType} from '@prisma/client';
import {db} from '@/lib/db';
import {isEmailConfigured,sendEmail} from '@/lib/email';
import {renderAureviaEmail} from '@/lib/email-template';
import {getServerConfiguration} from '@/lib/config/env';
import {isValidE164} from '@/lib/registration-validation';
import {sendTermiiSms,TermiiSmsDeliveryError} from '@/lib/termii-sms';

const MAX_ATTEMPTS=8;
const LEASE_MS=5*60_000;
const PRIVATE_ORIGIN_PATH=/^\/(?!\/)(?!.*\\)/;

type NotificationRecord={
	id:string;
	type:NotificationType;
	title:string;
	message:string;
	actionUrl:string|null;
	relatedEntity:string|null;
	relatedId:string|null;
};

function categoryEnabled(notification:NotificationRecord,preferences:{
	tradingAlerts:boolean;accountAlerts:boolean;marketingAnnouncements:boolean;
}){
	if(notification.type===NotificationType.SECURITY||notification.relatedEntity==='MANAGED_NOTICE_CRITICAL')return true;
	if(notification.type===NotificationType.ANNOUNCEMENT)return preferences.marketingAnnouncements;
	if(notification.type===NotificationType.TRADE||notification.type===NotificationType.MARKET)return preferences.tradingAlerts;
	return preferences.accountAlerts;
}

function safeActionUrl(value:string|null,baseUrl:string){
	if(!value||!PRIVATE_ORIGIN_PATH.test(value))return null;
	try{
		const url=new URL(value,baseUrl);
		return url.protocol==='https:'&&url.origin===new URL(baseUrl).origin?url.toString():null;
	}catch{return null}
}

function emailPayload(notification:NotificationRecord,baseUrl:string){
	const subject=notification.title.replace(/[\r\n]+/g,' ').slice(0,200);
	const actionUrl=safeActionUrl(notification.actionUrl,baseUrl);
	const text=`${notification.title}\n\n${notification.message}${actionUrl?`\n\nOpen Aurevia: ${actionUrl}`:''}`;
	const html=renderAureviaEmail({
		title:notification.title,
		paragraphs:[notification.message],
		...(actionUrl?{action:{label:'Open Aurevia',href:actionUrl}}:{}),
	});
	return {subject,text,html};
}

function smsPayload(notification:NotificationRecord){
	const message=`${notification.title}: ${notification.message}`.replace(/\s+/g,' ').trim();
	return message.length<=1000?message:`${message.slice(0,997)}...`;
}

function backoff(attempt:number,retryAfterSeconds?:number){
	const delaySeconds=retryAfterSeconds??Math.min(3600,30*2**Math.max(0,attempt-1));
	return new Date(Date.now()+Math.min(Math.max(delaySeconds,1),3600)*1000);
}

function shouldRetry(status:number|null,reason:string|undefined){
	if(reason==='not-configured')return true;
	if(status===null)return reason==='timeout'||reason==='network-error'||reason==='failed';
	return status===408||status===429||status>=500;
}

function safeFailureCode(channel:NotificationDeliveryChannel,error:unknown){
	if(channel===NotificationDeliveryChannel.SMS&&error instanceof TermiiSmsDeliveryError){
		if(error.providerCode==='INVALID_RECIPIENT')return 'INVALID_PHONE_NUMBER';
		if(error.failureStage==='configuration')return 'SMS_NOT_CONFIGURED';
		if(error.failureStage==='transport')return 'SMS_PROVIDER_UNAVAILABLE';
		if(error.failureStage==='invalid_response')return 'SMS_INVALID_RESPONSE';
		return error.httpStatus?`TERMII_HTTP_${error.httpStatus}`:'SMS_PROVIDER_REJECTED';
	}
	if(error&&typeof error==='object'&&'reason' in error&&typeof error.reason==='string'){
		if(error.reason==='invalid-recipient')return 'INVALID_EMAIL_ADDRESS';
		if(error.reason==='invalid-sender')return 'INVALID_EMAIL_SENDER';
		if(error.reason==='invalid-response')return 'EMAIL_INVALID_RESPONSE';
		if(error.reason==='not-configured')return 'EMAIL_NOT_CONFIGURED';
		if('httpStatus' in error&&typeof error.httpStatus==='number')return `EMAIL_HTTP_${error.httpStatus}`;
		return `EMAIL_${error.reason.replaceAll('-','_').toUpperCase()}`;
	}
	return channel===NotificationDeliveryChannel.EMAIL?'EMAIL_DELIVERY_FAILED':'SMS_DELIVERY_FAILED';
}

async function setSkipped(id:string,code:string){
	await db.notificationDelivery.updateMany({
		where:{id,status:NotificationDeliveryStatus.PROCESSING},
		data:{status:NotificationDeliveryStatus.SKIPPED,lockedAt:null,lastErrorCode:code},
	});
}

async function processOne(id:string,now:Date){
	const item=await db.notificationDelivery.findUnique({
		where:{id},
		select:{
			id: true,channel:true,attempts:true,userId:true,
			notification:{select:{id:true,type:true,title:true,message:true,actionUrl:true,relatedEntity:true,relatedId:true}},
			user:{select:{status:true,email:true,phone:true,phoneVerified:true}},
		},
	});
	if(!item)return {sent:false,retried:false,failed:true,skipped:false};

	const prefs=await db.notificationPreference.upsert({
		where:{userId:item.userId},
		update:{},
		create:{userId:item.userId},
		select:{emailEnabled:true,smsEnabled:true,tradingAlerts:true,securityAlerts:true,accountAlerts:true,marketingAnnouncements:true},
	});
	if(item.user.status!=='ACTIVE'){
		await setSkipped(id,'ACCOUNT_UNAVAILABLE');
		return {sent:false,retried:false,failed:false,skipped:true};
	}
	if(item.notification.type===NotificationType.KYC){
		await setSkipped(id,'SPECIALIZED_KYC_DELIVERY');
		return {sent:false,retried:false,failed:false,skipped:true};
	}
	if(!categoryEnabled(item.notification,prefs)){
		await setSkipped(id,'CATEGORY_DISABLED');
		return {sent:false,retried:false,failed:false,skipped:true};
	}
	if(item.channel===NotificationDeliveryChannel.EMAIL&&!prefs.emailEnabled&&item.notification.type!==NotificationType.SECURITY&&item.notification.relatedEntity!=='MANAGED_NOTICE_CRITICAL'){
		await setSkipped(id,'EMAIL_PREFERENCE_DISABLED');
		return {sent:false,retried:false,failed:false,skipped:true};
	}
	if(item.channel===NotificationDeliveryChannel.SMS&&!prefs.smsEnabled){
		await setSkipped(id,'SMS_CONSENT_REQUIRED');
		return {sent:false,retried:false,failed:false,skipped:true};
	}
	if(item.channel===NotificationDeliveryChannel.SMS&&(!item.user.phoneVerified||!item.user.phone||!isValidE164(item.user.phone))){
		await setSkipped(id,'VERIFIED_PHONE_UNAVAILABLE');
		return {sent:false,retried:false,failed:false,skipped:true};
	}
	if(item.channel===NotificationDeliveryChannel.SMS&&item.notification.type===NotificationType.WITHDRAWAL&&item.notification.relatedEntity==='FUNDING'&&item.notification.relatedId){
		const specialized=await db.withdrawalApprovalSmsOutbox.findUnique({
			where:{fundingRequestId:item.notification.relatedId},
			select:{status:true},
		});
		if(specialized&&specialized.status!== 'SKIPPED'){
			await setSkipped(id,'SPECIALIZED_WITHDRAWAL_SMS');
			return {sent:false,retried:false,failed:false,skipped:true};
		}
	}

	try{
		let providerMessageId:string|undefined;
		if(item.channel===NotificationDeliveryChannel.EMAIL){
			const config=getServerConfiguration();
			const delivery=await sendEmail({
				to:item.user.email,
				...emailPayload(item.notification,config.app.url),
			});
			if(!delivery.sent){
				const code=safeFailureCode(item.channel,delivery);
				const retry=shouldRetry(delivery.httpStatus??null,delivery.reason);
				const exhausted=item.attempts>=MAX_ATTEMPTS;
				await db.notificationDelivery.updateMany({
					where:{id,status:NotificationDeliveryStatus.PROCESSING},
					data:{
						status:retry&&!exhausted?NotificationDeliveryStatus.PENDING:NotificationDeliveryStatus.FAILED,
						lockedAt:null,
						...(retry&&!exhausted?{nextAttemptAt:backoff(item.attempts,delivery.retryAfterSeconds)}:{}),
						lastErrorCode:code,
					},
				});
				console.error('Notification email delivery failed.',{deliveryId:id,errorCode:code,httpStatus:delivery.httpStatus??null});
				return {sent:false,retried:retry&&!exhausted,failed:!retry||exhausted,skipped:false};
			}
			providerMessageId=delivery.providerMessageId;
		}else{
			const phone=item.user.phone;
			if(!phone||!isValidE164(phone)){
				await setSkipped(id,'VERIFIED_PHONE_UNAVAILABLE');
				return {sent:false,retried:false,failed:false,skipped:true};
			}
			providerMessageId=await sendTermiiSms(phone,smsPayload(item.notification));
		}
		await db.notificationDelivery.updateMany({
			where:{id,status:NotificationDeliveryStatus.PROCESSING},
			data:{
				status:NotificationDeliveryStatus.SENT,
				lockedAt:null,
				deliveredAt:now,
				providerMessageId:providerMessageId||null,
				lastErrorCode:null,
			},
		});
		return {sent:true,retried:false,failed:false,skipped:false};
	}catch(error){
		const status=error instanceof TermiiSmsDeliveryError?error.httpStatus:null;
		const code=safeFailureCode(item.channel,error);
		const retry=error instanceof TermiiSmsDeliveryError
			?error.failureStage==='transport'||(status!==null&&(status===408||status===429||status>=500))
			:shouldRetry(status,error instanceof Error?error.name:undefined);
		const exhausted=item.attempts>=MAX_ATTEMPTS;
		await db.notificationDelivery.updateMany({
			where:{id,status:NotificationDeliveryStatus.PROCESSING},
			data:{
				status:retry&&!exhausted?NotificationDeliveryStatus.PENDING:NotificationDeliveryStatus.FAILED,
				lockedAt:null,
				...(retry&&!exhausted?{nextAttemptAt:backoff(item.attempts,error instanceof TermiiSmsDeliveryError?error.retryAfterSeconds:undefined)}:{}),
				lastErrorCode:code,
			},
		});
		console.error('Notification channel delivery failed.',{deliveryId:id,channel:item.channel,errorCode:code,httpStatus:status});
		return {sent:false,retried:retry&&!exhausted,failed:!retry||exhausted,skipped:false};
	}
}

export async function processNotificationDeliveryQueue(batchSize=50,now=new Date()){
	const channels=[
		...(isEmailConfigured()?[NotificationDeliveryChannel.EMAIL]:[]),
		...(getServerConfiguration().verification.termiiConfigured?[NotificationDeliveryChannel.SMS]:[]),
	];
	const result={sent:0,retried:0,failed:0,skipped:0,attempted:0,paused:channels.length===0};
	if(!channels.length)return result;
	const leaseExpiredBefore=new Date(now.getTime()-LEASE_MS);
	await db.notificationDelivery.updateMany({
		where:{status:NotificationDeliveryStatus.PROCESSING,attempts:{gte:MAX_ATTEMPTS},lockedAt:{lt:leaseExpiredBefore}},
		data:{status:NotificationDeliveryStatus.FAILED,lockedAt:null,lastErrorCode:'DELIVERY_ATTEMPTS_EXHAUSTED'},
	});
	const candidates=await db.notificationDelivery.findMany({
		where:{
			channel:{in:channels},
			attempts:{lt:MAX_ATTEMPTS},
			OR:[
				{status:NotificationDeliveryStatus.PENDING,nextAttemptAt:{lte:now}},
				{status:NotificationDeliveryStatus.PROCESSING,lockedAt:{lt:leaseExpiredBefore}},
			],
		},
		select:{id:true,status:true},
		orderBy:{createdAt:'asc'},
		take:Math.max(1,Math.min(batchSize,100)),
	});
	for(const candidate of candidates){
		const claimable=candidate.status===NotificationDeliveryStatus.PENDING
			?{id:candidate.id,status:NotificationDeliveryStatus.PENDING,nextAttemptAt:{lte:now},attempts:{lt:MAX_ATTEMPTS}}
			:{id:candidate.id,status:NotificationDeliveryStatus.PROCESSING,lockedAt:{lt:leaseExpiredBefore},attempts:{lt:MAX_ATTEMPTS}};
		let claimedCount:number;
		try{
			const claimed=await db.notificationDelivery.updateMany({
				where:claimable,
				data:{status:NotificationDeliveryStatus.PROCESSING,lockedAt:now,attempts:{increment:1}},
			});
			claimedCount=claimed.count;
		}catch(error){
			result.failed++;
			console.error('Notification delivery claim failed.',{deliveryId:candidate.id,errorType:error instanceof Error?error.name:'UnknownError'});
			continue;
		}
		if(claimedCount!==1)continue;
		result.attempted++;
		try{
			const delivery=await processOne(candidate.id,now);
			if(delivery.sent)result.sent++;
			if(delivery.retried)result.retried++;
			if(delivery.failed)result.failed++;
			if(delivery.skipped)result.skipped++;
		}catch(error){
			result.failed++;
			console.error('Notification delivery record failed.',{deliveryId:candidate.id,errorType:error instanceof Error?error.name:'UnknownError'});
		}
	}
	return result;
}
