import {beforeEach,describe,expect,it,vi} from 'vitest';

const mocks=vi.hoisted(()=>({
	requireAdmin:vi.fn(),
	transaction:vi.fn(),
	requestFindUnique:vi.fn(),
	requestUpdateMany:vi.fn(),
	requestFindUniqueOrThrow:vi.fn(),
	userFindUniqueOrThrow:vi.fn(),
	userUpdateMany:vi.fn(),
	verificationFindFirst:vi.fn(),
	verificationUpdateMany:vi.fn(),
	documentFindMany:vi.fn(),
	documentUpdateMany:vi.fn(),
	profileUpdateMany:vi.fn(),
	verificationEventCreate:vi.fn(),
	auditCreate:vi.fn(),
	createNotification:vi.fn(),
	enqueueKycEmail:vi.fn(),
	queueTierThreeRequestAfterKycApproval:vi.fn(),
}));

vi.mock('@/lib/auth',()=>({requireAdmin:mocks.requireAdmin}));
vi.mock('@/lib/db',()=>({db:{$transaction:mocks.transaction}}));
vi.mock('@/lib/notifications',()=>({createNotification:mocks.createNotification}));
vi.mock('@/lib/kyc-email-outbox',()=>({enqueueKycEmail:mocks.enqueueKycEmail}));
vi.mock('@/lib/kyc-tier-promotion',()=>({queueTierThreeRequestAfterKycApproval:mocks.queueTierThreeRequestAfterKycApproval}));

import {PATCH} from '@/app/api/admin/tier-requests/route';

const now=new Date('2026-11-15T10:00:00Z');

function request(status:'APPROVED'|'REJECTED'|'NEEDS_INFORMATION'){
	return new Request('http://localhost/api/admin/tier-requests',{
		method:'PATCH',
		headers:{'content-type':'application/json'},
		body:JSON.stringify({id:'tier-request-1',status,reason:'Reviewed required identity evidence.'}),
	});
}

describe('administrator Tier 2 request decisions',()=>{
	beforeEach(()=>{
		vi.clearAllMocks();
		mocks.requireAdmin.mockResolvedValue({id:'admin-1'});
		mocks.requestFindUnique.mockResolvedValue({
			id:'tier-request-1',userId:'user-1',currentTier:1,requestedTier:2,status:'PENDING_REVIEW',
			updatedAt:now,
		});
		mocks.requestUpdateMany.mockResolvedValue({count:1});
		mocks.requestFindUniqueOrThrow.mockResolvedValue({
			id:'tier-request-1',userId:'user-1',currentTier:1,requestedTier:2,status:'APPROVED',
			updatedAt:now,
		});
		mocks.userFindUniqueOrThrow.mockResolvedValue({
			id:'user-1',role:'USER',status:'ACTIVE',accountMode:'REAL',approvedTier:1,kycStatus:'PENDING',
			name:'Customer Example',country:'United States',phone:null,phoneVerified:false,
			kyc:{submittedAt:now,address:'100 Main Street'},
			kycDocuments:[],
		});
		mocks.userUpdateMany.mockResolvedValue({count:1});
		mocks.verificationFindFirst.mockResolvedValue({id:'case-1',status:'PENDING_REVIEW',updatedAt:now,documentType:'PASSPORT'});
		mocks.verificationUpdateMany.mockResolvedValue({count:1});
		mocks.documentFindMany.mockResolvedValue([
			{id:'front-1',kind:'IDENTITY_DOCUMENT',documentSide:'FRONT',status:'SUBMITTED'},
			{id:'selfie-1',kind:'SELFIE',documentSide:'SELFIE',status:'SUBMITTED'},
		]);
		mocks.documentUpdateMany.mockResolvedValue({count:2});
		mocks.profileUpdateMany.mockResolvedValue({count:1});
		mocks.verificationEventCreate.mockResolvedValue({});
		mocks.auditCreate.mockResolvedValue({});
		mocks.createNotification.mockResolvedValue({});
		mocks.enqueueKycEmail.mockResolvedValue(undefined);
		mocks.queueTierThreeRequestAfterKycApproval.mockResolvedValue(false);
		mocks.transaction.mockImplementation(async(callback:(tx:unknown)=>Promise<unknown>)=>callback({
			tierUpgradeRequest:{findUnique:mocks.requestFindUnique,updateMany:mocks.requestUpdateMany,findUniqueOrThrow:mocks.requestFindUniqueOrThrow},
			user:{findUniqueOrThrow:mocks.userFindUniqueOrThrow,updateMany:mocks.userUpdateMany},
			kycVerification:{findFirst:mocks.verificationFindFirst,updateMany:mocks.verificationUpdateMany},
			kycDocument:{findMany:mocks.documentFindMany,updateMany:mocks.documentUpdateMany},
			kycProfile:{updateMany:mocks.profileUpdateMany},
			kycVerificationEvent:{create:mocks.verificationEventCreate},
			auditLog:{create:mocks.auditCreate},
		}));
	});

	it('approves the Tier 2 request and identity case in one transaction',async()=>{
		const response=await PATCH(request('APPROVED'));

		expect(response.status).toBe(200);
		expect(mocks.requestUpdateMany).toHaveBeenCalledWith(expect.objectContaining({
			where:expect.objectContaining({id:'tier-request-1',status:'PENDING_REVIEW'}),
			data:expect.objectContaining({status:'APPROVED',reviewedById:'admin-1'}),
		}));
		expect(mocks.verificationUpdateMany).toHaveBeenCalledWith(expect.objectContaining({
			where:expect.objectContaining({id:'case-1',status:'PENDING_REVIEW'}),
			data:expect.objectContaining({status:'APPROVED',reviewedById:'admin-1'}),
		}));
		expect(mocks.userUpdateMany).toHaveBeenCalledWith(expect.objectContaining({
			data:expect.objectContaining({approvedTier:2,kycStatus:'APPROVED'}),
		}));
		expect(mocks.auditCreate).toHaveBeenCalledWith(expect.objectContaining({data:expect.objectContaining({
			actorId:'admin-1',action:'TIER_REQUEST_REVIEWED',
		})}));
	});

	it('rejects both the Tier 2 request and pending identity case without activating the tier',async()=>{
		const response=await PATCH(request('REJECTED'));

		expect(response.status).toBe(200);
		expect(mocks.verificationUpdateMany).toHaveBeenCalledWith(expect.objectContaining({
			data:expect.objectContaining({status:'REJECTED'}),
		}));
		expect(mocks.userUpdateMany).toHaveBeenCalledWith(expect.objectContaining({
			data:{kycStatus:'REJECTED',verifiedAt:null},
		}));
		expect(mocks.userUpdateMany.mock.calls[0][0].data).not.toHaveProperty('approvedTier');
	});

	it('requests replacement evidence without unlocking Tier 2',async()=>{
		const response=await PATCH(request('NEEDS_INFORMATION'));

		expect(response.status).toBe(200);
		expect(mocks.verificationUpdateMany).toHaveBeenCalledWith(expect.objectContaining({
			data:expect.objectContaining({status:'RESUBMISSION_REQUIRED'}),
		}));
		expect(mocks.documentUpdateMany).toHaveBeenCalledWith(expect.objectContaining({
			data:expect.objectContaining({status:'RESUBMISSION_REQUIRED'}),
		}));
		expect(mocks.userUpdateMany).toHaveBeenCalledWith(expect.objectContaining({
			data:{kycStatus:'NEEDS_CHANGES',verifiedAt:null},
		}));
	});

	it('denies a non-admin before opening the decision transaction',async()=>{
		mocks.requireAdmin.mockRejectedValue(new Error('FORBIDDEN'));

		const response=await PATCH(request('APPROVED'));

		expect(response.status).toBe(403);
		expect(mocks.transaction).not.toHaveBeenCalled();
	});
});
