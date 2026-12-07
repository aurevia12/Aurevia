import {beforeEach,describe,expect,it,vi} from 'vitest';

const mocks=vi.hoisted(()=>({requireAdmin:vi.fn(),groupBy:vi.fn(),findMany:vi.fn()}));

vi.mock('@/lib/auth',()=>({requireAdmin:mocks.requireAdmin}));
vi.mock('@/lib/db',()=>({db:{
	notificationDelivery:{groupBy:mocks.groupBy,findMany:mocks.findMany},
	pushDelivery:{groupBy:mocks.groupBy,findMany:mocks.findMany},
}}));
vi.mock('@/lib/rate-limit',()=>({rateLimit:vi.fn()}));

import {GET} from '@/app/api/admin/notification-deliveries/route';

describe('admin notification delivery review',()=>{
	beforeEach(()=>{vi.clearAllMocks()});

	it('rejects unauthorized delivery history access before querying delivery records',async()=>{
		mocks.requireAdmin.mockRejectedValue(new Error('FORBIDDEN'));
		const response=await GET();
		expect(response.status).toBe(403);
		expect(mocks.groupBy).not.toHaveBeenCalled();
		expect(mocks.findMany).not.toHaveBeenCalled();
	});

	it('limits delivery review to aggregate statuses and failures without recipient details',async()=>{
		mocks.requireAdmin.mockResolvedValue({id:'admin-1'});
		mocks.groupBy.mockResolvedValue([]);
		mocks.findMany.mockResolvedValue([]);
		const response=await GET();
		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({counts:[],failures:[]});
		expect(mocks.findMany).toHaveBeenCalledWith(expect.objectContaining({
			where:{status:'FAILED'},take:50,
		}));
	});
});
