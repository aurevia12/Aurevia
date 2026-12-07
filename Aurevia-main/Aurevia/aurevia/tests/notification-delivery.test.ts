import {beforeEach,describe,expect,it,vi} from 'vitest';
import {NotificationDeliveryChannel,NotificationType} from '@prisma/client';

const mocks=vi.hoisted(()=>({
	findMany:vi.fn(),findUnique:vi.fn(),updateMany:vi.fn(),preferenceUpsert:vi.fn(),specializedSmsFind:vi.fn(),
	emailConfigured:vi.fn(),termiiConfigured:vi.fn(),sendEmail:vi.fn(),sendSms:vi.fn(),
}));

vi.mock('@/lib/db',()=>({db:{
	notificationDelivery:{findMany:mocks.findMany,findUnique:mocks.findUnique,updateMany:mocks.updateMany},
	notificationPreference:{upsert:mocks.preferenceUpsert},
	withdrawalApprovalSmsOutbox:{findUnique:mocks.specializedSmsFind},
}}));
vi.mock('@/lib/email',()=>({isEmailConfigured:mocks.emailConfigured,sendEmail:mocks.sendEmail}));
vi.mock('@/lib/config/env',()=>({getServerConfiguration:()=>({
	app:{url:'https://aurevia.example'},
	verification:{termiiConfigured:mocks.termiiConfigured()},
})}));
vi.mock('@/lib/termii-sms',async importOriginal=>{
	const original=await importOriginal<typeof import('@/lib/termii-sms')>();
	return {sendTermiiSms:mocks.sendSms,TermiiSmsDeliveryError:original.TermiiSmsDeliveryError};
});

import {processNotificationDeliveryQueue} from '@/lib/notification-delivery';
import {TermiiSmsDeliveryError} from '@/lib/termii-sms';

const preferences={emailEnabled:true,smsEnabled:true,tradingAlerts:true,securityAlerts:true,accountAlerts:true,marketingAnnouncements:false};

function item(channel:NotificationDeliveryChannel){
	return {
		id:`delivery-${channel.toLowerCase()}`,
		channel,
		attempts:1,
		userId:'user-1',
		notification:{
			id:'notification-1',type:NotificationType.ACCOUNT,title:'Account update',
			message:'Your account has an update.',actionUrl:'/wallet',relatedEntity:null,relatedId:null,
		},
		user:{status:'ACTIVE',email:'person@example.invalid',phone:'+2348012345678',phoneVerified:true},
	};
}

beforeEach(()=>{
	vi.clearAllMocks();
	mocks.emailConfigured.mockReturnValue(true);
	mocks.termiiConfigured.mockReturnValue(true);
	mocks.findMany.mockResolvedValue([{id:'delivery-email',status:'PENDING'},{id:'delivery-sms',status:'PENDING'}]);
	mocks.findUnique.mockImplementation(({where}:{where:{id:string}})=>Promise.resolve(item(where.id.endsWith('email')?NotificationDeliveryChannel.EMAIL:NotificationDeliveryChannel.SMS)));
	mocks.updateMany.mockResolvedValue({count:1});
	mocks.preferenceUpsert.mockResolvedValue(preferences);
	mocks.specializedSmsFind.mockResolvedValue(null);
	mocks.sendEmail.mockResolvedValue({sent:true,provider:'brevo',providerMessageId:'brevo-id'});
	mocks.sendSms.mockResolvedValue('termii-id');
});

describe('notification channel delivery queue',()=>{
	it('delivers email and SMS independently and records provider acceptance ids',async()=>{
		const result=await processNotificationDeliveryQueue();

		expect(result).toMatchObject({attempted:2,sent:2,failed:0,retried:0,skipped:0});
		expect(mocks.sendEmail).toHaveBeenCalledWith(expect.objectContaining({
			to:'person@example.invalid',
			subject:'Account update',
			text:expect.stringContaining('https://aurevia.example/wallet'),
			html:expect.stringContaining('Open Aurevia'),
		}));
		expect(mocks.sendSms).toHaveBeenCalledWith('+2348012345678','Account update: Your account has an update.');
		expect(mocks.updateMany).toHaveBeenCalledWith(expect.objectContaining({
			where:{id:'delivery-email',status:'PROCESSING'},
			data:expect.objectContaining({status:'SENT',providerMessageId:'brevo-id'}),
		}));
		expect(mocks.updateMany).toHaveBeenCalledWith(expect.objectContaining({
			where:{id:'delivery-sms',status:'PROCESSING'},
			data:expect.objectContaining({status:'SENT',providerMessageId:'termii-id'}),
		}));
	});

	it('continues SMS delivery when the email provider is unavailable and schedules retry',async()=>{
		const log=vi.spyOn(console,'error').mockImplementation(()=>undefined);
		mocks.sendEmail.mockResolvedValue({sent:false,provider:'brevo',reason:'provider-rejected',httpStatus:503});

		const result=await processNotificationDeliveryQueue();

		expect(result).toMatchObject({attempted:2,sent:1,retried:1,failed:0});
		expect(mocks.sendSms).toHaveBeenCalledOnce();
		expect(mocks.updateMany).toHaveBeenCalledWith(expect.objectContaining({
			where:{id:'delivery-email',status:'PROCESSING'},
			data:expect.objectContaining({status:'PENDING',lastErrorCode:'EMAIL_HTTP_503',nextAttemptAt:expect.any(Date)}),
		}));
		log.mockRestore();
	});

	it('does not send SMS without explicit consent or a verified E.164 number',async()=>{
		mocks.preferenceUpsert.mockResolvedValue({...preferences,smsEnabled:false});
		const result=await processNotificationDeliveryQueue();
		expect(result.skipped).toBe(1);
		expect(mocks.sendSms).not.toHaveBeenCalled();

		vi.clearAllMocks();
		mocks.emailConfigured.mockReturnValue(false);
		mocks.termiiConfigured.mockReturnValue(true);
		mocks.findMany.mockResolvedValue([{id:'delivery-sms',status:'PENDING'}]);
		mocks.findUnique.mockResolvedValue({...item(NotificationDeliveryChannel.SMS),user:{status:'ACTIVE',email:'person@example.invalid',phone:'not-a-phone',phoneVerified:true}});
		mocks.updateMany.mockResolvedValue({count:1});
		mocks.preferenceUpsert.mockResolvedValue(preferences);
		const invalidPhoneResult=await processNotificationDeliveryQueue();
		expect(invalidPhoneResult.skipped).toBe(1);
		expect(mocks.sendSms).not.toHaveBeenCalled();
	});

	it('keeps queued work paused rather than failing it when providers are not configured',async()=>{
		mocks.emailConfigured.mockReturnValue(false);
		mocks.termiiConfigured.mockReturnValue(false);

		await expect(processNotificationDeliveryQueue()).resolves.toMatchObject({paused:true,attempted:0});
		expect(mocks.findMany).not.toHaveBeenCalled();
	});

	it('delivers critical administrative notices despite optional category preferences',async()=>{
		mocks.findMany.mockResolvedValue([{id:'delivery-email',status:'PENDING'},{id:'delivery-sms',status:'PENDING'}]);
		mocks.findUnique.mockImplementation(({where}:{where:{id:string}})=>Promise.resolve({
			...item(where.id.endsWith('email')?NotificationDeliveryChannel.EMAIL:NotificationDeliveryChannel.SMS),
			notification:{...item(NotificationDeliveryChannel.EMAIL).notification,type:NotificationType.ANNOUNCEMENT,relatedEntity:'MANAGED_NOTICE_CRITICAL'},
		}));
		mocks.preferenceUpsert.mockResolvedValue({...preferences,emailEnabled:false,smsEnabled:false,accountAlerts:false,marketingAnnouncements:false});

		const result=await processNotificationDeliveryQueue();

		expect(result).toMatchObject({sent:1,skipped:1});
		expect(mocks.sendEmail).toHaveBeenCalledOnce();
		expect(mocks.sendSms).not.toHaveBeenCalled();
	});

	it('backs off Termii rate limits using the provider retry-after value',async()=>{
		const log=vi.spyOn(console,'error').mockImplementation(()=>undefined);
		mocks.findMany.mockResolvedValue([{id:'delivery-sms',status:'PENDING'}]);
		mocks.findUnique.mockResolvedValue(item(NotificationDeliveryChannel.SMS));
		mocks.sendSms.mockRejectedValue(new TermiiSmsDeliveryError('provider_response',429,'RATE_LIMITED',null,120));

		const result=await processNotificationDeliveryQueue();

		expect(result.retried).toBe(1);
		expect(mocks.updateMany).toHaveBeenCalledWith(expect.objectContaining({
			where:{id:'delivery-sms',status:'PROCESSING'},
			data:expect.objectContaining({status:'PENDING',lastErrorCode:'TERMII_HTTP_429'}),
		}));
		const retryUpdate=mocks.updateMany.mock.calls.find(([query])=>query.where?.id==='delivery-sms'&&query.data?.status==='PENDING');
		expect(retryUpdate?.[0].data.nextAttemptAt.getTime()).toBeGreaterThanOrEqual(Date.now()+119_000);
		log.mockRestore();
	});
});
