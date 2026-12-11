import {beforeEach,describe,expect,it,vi} from 'vitest';

const mocks=vi.hoisted(()=>({
	verificationFindFirst:vi.fn(),
	userFindUnique:vi.fn(),
	documentFindMany:vi.fn(),
	tierRequestFindFirst:vi.fn(),
	tierRequestCreate:vi.fn(),
	auditCreate:vi.fn(),
	createNotification:vi.fn(),
	notifyActiveAdmins:vi.fn(),
}));

vi.mock('@/lib/notifications',()=>({createNotification:mocks.createNotification,notifyActiveAdmins:mocks.notifyActiveAdmins}));

import {queueTierThreeRequestAfterKycApproval} from '@/lib/kyc-tier-promotion';

function tx(){
	return {
		kycVerification:{findFirst:mocks.verificationFindFirst},
		user:{findUnique:mocks.userFindUnique},
		kycDocument:{findMany:mocks.documentFindMany},
		tierUpgradeRequest:{findFirst:mocks.tierRequestFindFirst,create:mocks.tierRequestCreate},
		auditLog:{create:mocks.auditCreate},
	} as never;
}

describe('KYC Tier 3 request creation',()=>{
	beforeEach(()=>{
		vi.clearAllMocks();
		mocks.verificationFindFirst.mockResolvedValue({id:'case-1'});
		mocks.userFindUnique.mockResolvedValue({
			id:'user-1',role:'USER',status:'ACTIVE',accountMode:'REAL',approvedTier:2,kycStatus:'APPROVED',
			name:'Customer Example',country:'United States',phone:null,kyc:{address:'100 Main Street'},
			kycDocuments:[{status:'APPROVED'}],
		});
		mocks.documentFindMany.mockResolvedValue([{kind:'IDENTITY_DOCUMENT'},{kind:'SELFIE'}]);
		mocks.tierRequestFindFirst.mockResolvedValue(null);
		mocks.tierRequestCreate.mockResolvedValue({id:'tier-request-3'});
		mocks.auditCreate.mockResolvedValue({});
		mocks.createNotification.mockResolvedValue({});
		mocks.notifyActiveAdmins.mockResolvedValue([]);
	});

	it('queues an explicit Tier 3 review instead of promoting automatically',async()=>{
		await expect(queueTierThreeRequestAfterKycApproval(tx(),{
			userId:'user-1',verificationId:'case-1',administratorId:'admin-1',
		})).resolves.toBe(true);

		expect(mocks.tierRequestCreate).toHaveBeenCalledWith({data:{userId:'user-1',currentTier:2,requestedTier:3}});
		expect(mocks.auditCreate).toHaveBeenCalledWith(expect.objectContaining({data:expect.objectContaining({
			actorId:'admin-1',action:'TIER_UPGRADE_REQUESTED',entityId:'tier-request-3',
		})}));
		expect(mocks.createNotification).toHaveBeenCalledWith(expect.anything(),expect.objectContaining({
			dedupeKey:'tier-request:tier-request-3:user',type:'ACCOUNT',
		}));
		expect(mocks.notifyActiveAdmins).toHaveBeenCalledOnce();
	});

	it('does not queue Tier 3 when proof of address is missing',async()=>{
		mocks.userFindUnique.mockResolvedValue({
			id:'user-1',role:'USER',status:'ACTIVE',accountMode:'REAL',approvedTier:2,kycStatus:'APPROVED',
			name:'Customer Example',country:'United States',phone:null,kyc:{address:'100 Main Street'},kycDocuments:[],
		});

		await expect(queueTierThreeRequestAfterKycApproval(tx(),{
			userId:'user-1',verificationId:'case-1',administratorId:'admin-1',
		})).resolves.toBe(false);
		expect(mocks.tierRequestCreate).not.toHaveBeenCalled();
	});

	it('does not duplicate an open Tier 3 request',async()=>{
		mocks.tierRequestFindFirst.mockResolvedValue({id:'existing-request',requestedTier:3});

		await expect(queueTierThreeRequestAfterKycApproval(tx(),{
			userId:'user-1',verificationId:'case-1',administratorId:'admin-1',
		})).resolves.toBe(false);
		expect(mocks.tierRequestCreate).not.toHaveBeenCalled();
	});
});
