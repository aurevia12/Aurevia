import {beforeEach,describe,expect,it,vi} from 'vitest';

const mocks=vi.hoisted(()=>({
	requireUser:vi.fn(),userFindUnique:vi.fn(),preferenceUpsert:vi.fn(),termiiConfigured:vi.fn(),isSameOrigin:vi.fn(),
}));

vi.mock('@/lib/auth',()=>({requireUser:mocks.requireUser}));
vi.mock('@/lib/db',()=>({db:{
	user:{findUnique:mocks.userFindUnique},
	notificationPreference:{upsert:mocks.preferenceUpsert},
}}));
vi.mock('@/lib/rate-limit',()=>({rateLimit:vi.fn()}));
vi.mock('@/lib/push-notifications',()=>({isSameOriginRequest:mocks.isSameOrigin}));
vi.mock('@/lib/config/env',()=>({getServerConfiguration:()=>({
	email:{configured:true},
	verification:{termiiConfigured:mocks.termiiConfigured()},
})}));

import {GET,PATCH} from '@/app/api/notifications/preferences/route';

const defaults={
	emailEnabled:true,smsEnabled:false,tradingAlerts:true,securityAlerts:true,accountAlerts:true,marketingAnnouncements:false,
};

function patch(body:unknown){
	return PATCH(new Request('https://aurevia.example/api/notifications/preferences',{
		method:'PATCH',
		headers:{origin:'https://aurevia.example','content-type':'application/json'},
		body:JSON.stringify(body),
	}));
}

beforeEach(()=>{
	vi.clearAllMocks();
	mocks.requireUser.mockResolvedValue({id:'user-1'});
	mocks.userFindUnique.mockResolvedValue({status:'ACTIVE',phone:'+2348012345678',phoneVerified:true});
	mocks.preferenceUpsert.mockResolvedValue(defaults);
	mocks.termiiConfigured.mockReturnValue(true);
	mocks.isSameOrigin.mockReturnValue(true);
});

describe('notification preference endpoint',()=>{
	it('returns only channel availability and preferences, never contact details',async()=>{
		const response=await GET();
		const result=await response.json();
		expect(response.status).toBe(200);
		expect(result).toMatchObject({preferences:defaults,availability:{email:true,sms:true,phoneVerified:true}});
		expect(JSON.stringify(result)).not.toContain('+2348012345678');
		expect(JSON.stringify(result)).not.toContain('@');
	});

	it('requires the configured Termii sender before opting into SMS',async()=>{
		mocks.termiiConfigured.mockReturnValue(false);
		const response=await patch({smsEnabled:true});
		expect(response.status).toBe(503);
		expect(mocks.preferenceUpsert).not.toHaveBeenCalled();
	});

	it('requires a verified valid phone number before enabling SMS',async()=>{
		mocks.userFindUnique.mockResolvedValue({status:'ACTIVE',phone:'not-a-number',phoneVerified:true});
		const response=await patch({smsEnabled:true});
		expect(response.status).toBe(409);
		expect(mocks.preferenceUpsert).not.toHaveBeenCalled();
	});

	it('does not allow security alerts to be disabled',async()=>{
		const response=await patch({securityAlerts:false});
		expect(response.status).toBe(400);
		expect(mocks.preferenceUpsert).not.toHaveBeenCalled();
	});

	it('saves explicit SMS consent for an eligible account',async()=>{
		const response=await patch({smsEnabled:true});
		expect(response.status).toBe(200);
		expect(mocks.preferenceUpsert).toHaveBeenCalledWith(expect.objectContaining({
			where:{userId:'user-1'},update:{smsEnabled:true},create:{userId:'user-1',smsEnabled:true},
		}));
	});
});
