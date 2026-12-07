import {beforeEach,describe,expect,it,vi} from 'vitest';

const mocks=vi.hoisted(()=>({
	requireUser:vi.fn(),
	userFindUnique:vi.fn(),
	managedNoticeFindMany:vi.fn(),
	notificationFindMany:vi.fn(),
	notificationFindFirst:vi.fn(),
	notificationUpdateMany:vi.fn(),
	notificationDeleteMany:vi.fn(),
	notificationCount:vi.fn(),
	visibilityDeleteMany:vi.fn(),
	visibilityFindMany:vi.fn(),
	visibilityUpsert:vi.fn(),
	transaction:vi.fn(),
}));
vi.mock('@/lib/auth',()=>({requireUser:mocks.requireUser}));
vi.mock('@/lib/db',()=>({db:{
	user:{findUnique:mocks.userFindUnique},
	managedNotice:{findMany:mocks.managedNoticeFindMany},
	notification:{findMany:mocks.notificationFindMany,findFirst:mocks.notificationFindFirst,updateMany:mocks.notificationUpdateMany,deleteMany:mocks.notificationDeleteMany,count:mocks.notificationCount},
	activityVisibilityPreference:{findMany:mocks.visibilityFindMany,upsert:mocks.visibilityUpsert,deleteMany:mocks.visibilityDeleteMany},
	$transaction:mocks.transaction,
}}));

import {DELETE,GET,PATCH} from '@/app/api/notifications/route';

const req=(method:string,body:unknown)=>new Request('https://aurevia.test/api/notifications',{method,headers:{'content-type':'application/json'},body:JSON.stringify(body)});

beforeEach(()=>{
	vi.clearAllMocks();
	mocks.requireUser.mockResolvedValue({id:'owner-1'});
	mocks.userFindUnique.mockResolvedValue({accountMode:'DEMO',status:'ACTIVE'});
	mocks.managedNoticeFindMany.mockResolvedValue([]);
	mocks.notificationFindMany.mockResolvedValue([{id:'notice-1',title:'Account update',message:'An update is available.',isRead:false,deliveries:[],pushOutbox:null}]);
	mocks.notificationFindFirst.mockResolvedValue(null);
	mocks.notificationUpdateMany.mockResolvedValue({count:1});
	mocks.notificationDeleteMany.mockResolvedValue({count:1});
	mocks.notificationCount.mockResolvedValue(0);
	mocks.visibilityDeleteMany.mockResolvedValue({count:0});
	mocks.visibilityFindMany.mockResolvedValue([]);
	mocks.visibilityUpsert.mockResolvedValue({});
	mocks.transaction.mockImplementation(async(operation:(tx:unknown)=>unknown)=>operation({
		notification:{findMany:mocks.notificationFindMany,deleteMany:mocks.notificationDeleteMany},
		activityVisibilityPreference:{upsert:mocks.visibilityUpsert,deleteMany:mocks.visibilityDeleteMany},
	}));
});

describe('notification retention controls',()=>{
	it('returns the active account mode with mode-scoped notification results',async()=>{
		mocks.userFindUnique.mockResolvedValueOnce({accountMode:'REAL',status:'ACTIVE'});
		const response=await GET(new Request('https://aurevia.test/api/notifications?limit=8'));
		expect(response.status).toBe(200);
		expect(await response.json()).toMatchObject({accountMode:'REAL',notifications:[{id:'notice-1'}]});
		expect(mocks.notificationFindMany).toHaveBeenCalledWith(expect.objectContaining({
			where:expect.objectContaining({userId:'owner-1',OR:[{accountMode:'REAL'},{accountMode:null}]}),
		}));
	});

	it('returns provider statuses in user history without exposing provider details',async()=>{
		mocks.notificationFindMany.mockResolvedValueOnce([{
			id:'notice-1',title:'Account update',message:'An update is available.',isRead:false,
			deliveries:[{channel:'EMAIL',status:'FAILED'}],
			pushOutbox:{id:'push-outbox-1',status:'COMPLETED',deliveries:[{status:'SENT'}]},
		}]);
		const response=await GET(new Request('https://aurevia.test/api/notifications?limit=8'));
		const result=await response.json();
		expect(result.notifications[0].deliveryStatuses).toEqual([
			{channel:'EMAIL',status:'FAILED'},
			{channel:'WEB_PUSH',status:'SENT'},
		]);
		expect(JSON.stringify(result)).not.toContain('providerMessageId');
	});

	it('limits inbox visibility to currently published user-visible notices',async()=>{
		mocks.managedNoticeFindMany.mockResolvedValueOnce([{
			id:'public-notice',title:'Service update',content:'A service update is available.',
			publishedAt:new Date('2026-11-10T12:00:00.000Z'),
		}]);
		const response=await GET(new Request('https://aurevia.test/api/notifications?limit=8'));
		expect(response.status).toBe(200);
		expect(mocks.managedNoticeFindMany).toHaveBeenCalledWith(expect.objectContaining({
			where:expect.objectContaining({
				type:'ANNOUNCEMENT',status:'PUBLISHED',enabled:true,
				visibility:{in:['USERS','SYSTEM_CRITICAL']},
			}),
		}));
		const inboxQuery=mocks.notificationFindMany.mock.calls[0]?.[0];
		expect(inboxQuery?.where.AND).toContainEqual({OR:[
			{relatedEntity:null},
			{relatedEntity:{notIn:['MANAGED_NOTICE','MANAGED_NOTICE_CRITICAL']}},
			{relatedEntity:'MANAGED_NOTICE',relatedId:{in:['public-notice:2026-11-10T12:00:00.000Z']}},
			{relatedEntity:'MANAGED_NOTICE_CRITICAL',relatedId:{in:['public-notice:2026-11-10T12:00:00.000Z']}},
		]});
	});

	it('excludes notifications already moved to the account Delete Station',async()=>{
		mocks.visibilityFindMany.mockResolvedValueOnce([{sourceId:'hidden-notice'}]);
		const response=await GET(new Request('https://aurevia.test/api/notifications?limit=8'));
		expect(response.status).toBe(200);
		const inboxQuery=mocks.notificationFindMany.mock.calls[0]?.[0];
		expect(inboxQuery?.where.AND).toContainEqual({id:{notIn:['hidden-notice']}});
	});

	it('archives a notification only when it belongs to the authenticated user',async()=>{
		const response=await PATCH(req('PATCH',{action:'archive',id:'notice-1'}));
		expect(response.status).toBe(200);
		expect(mocks.notificationUpdateMany).toHaveBeenCalledWith(expect.objectContaining({where:expect.objectContaining({id:'notice-1',userId:'owner-1',OR:[{accountMode:'DEMO'},{accountMode:null}]}),data:{archivedAt:expect.any(Date)}}));
	});

	it('moves an eligible notification into hidden history without deleting its record',async()=>{
		mocks.notificationFindMany.mockResolvedValueOnce([{id:'notice-1'}]);
		const response=await DELETE(req('DELETE',{ids:['notice-1']}));
		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({ok:true,hidden:1});
		expect(mocks.notificationFindMany.mock.calls[0]?.[0]).toMatchObject({where:{id:{in:['notice-1']},userId:'owner-1',isRead:true,pushOutbox:null,OR:[{accountMode:'DEMO'},{accountMode:null}]} ,select:{id:true}});
		expect(mocks.visibilityUpsert).toHaveBeenCalledWith(expect.objectContaining({
			where:{userId_accountMode_sourceType_sourceId:{userId:'owner-1',accountMode:'DEMO',sourceType:'notification',sourceId:'notice-1'}},
			create:expect.objectContaining({hiddenAt:expect.any(Date)}),
			update:{hiddenAt:expect.any(Date)},
		}));
		expect(mocks.notificationDeleteMany).not.toHaveBeenCalled();
	});

	it('refuses to hide a notification with pending delivery or outside the active account mode',async()=>{
		mocks.notificationFindMany.mockResolvedValueOnce([]);
		const response=await DELETE(req('DELETE',{ids:['foreign-or-not-deliverable']}));
		expect(response.status).toBe(409);
		expect(await response.json()).toMatchObject({error:'Only read notifications without a pending delivery record can be removed from history.'});
		expect(mocks.visibilityUpsert).not.toHaveBeenCalled();
	});

	it('does not allow managing a notification scoped to the other account mode',async()=>{
		mocks.userFindUnique.mockResolvedValueOnce({accountMode:'REAL',status:'ACTIVE'});
		mocks.notificationFindMany.mockResolvedValueOnce([]);
		const response=await DELETE(req('DELETE',{ids:['demo-notice']}));
		expect(response.status).toBe(409);
		expect(mocks.notificationFindMany).toHaveBeenCalledWith(expect.objectContaining({where:expect.objectContaining({OR:[{accountMode:'REAL'},{accountMode:null}]})}));
		expect(mocks.visibilityUpsert).not.toHaveBeenCalled();
	});

	it('rejects oversized bulk deletion requests',async()=>{
		const response=await DELETE(req('DELETE',{ids:Array.from({length:101},(_,index)=>`notice-${index}`)}));
		expect(response.status).toBe(400);
		expect(mocks.transaction).not.toHaveBeenCalled();
	});
});
