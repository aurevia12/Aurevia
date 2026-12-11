import {beforeEach,describe,expect,it,vi} from 'vitest';

const mocks=vi.hoisted(()=>({
	requireUser:vi.fn(),
	rateLimit:vi.fn(),
	userFindUnique:vi.fn(),
	kycDocumentFindMany:vi.fn(),
	transaction:vi.fn(),
	caseFindFirst:vi.fn(),
	caseCreate:vi.fn(),
	caseUpdateMany:vi.fn(),
	eventCreate:vi.fn(),
	documentCreate:vi.fn(),
	draftDeleteMany:vi.fn(),
	tierRequestCreate:vi.fn(),
	tierRequestFindFirst:vi.fn(),
	tierRequestUpdateMany:vi.fn(),
	tierRequestFindUniqueOrThrow:vi.fn(),
	auditCreate:vi.fn(),
	validateKycImage:vi.fn(),
	createPrivateObjectKey:vi.fn(),
	uploadPrivateObject:vi.fn(),
	deletePrivateObject:vi.fn(),
	createPrivateFileKeyEnvelopeRows:vi.fn(),
	createNotification:vi.fn(),
	notifyActiveAdmins:vi.fn(),
	enqueueKycEmail:vi.fn(),
}));

vi.mock('@/lib/auth',()=>({requireUser:mocks.requireUser}));
vi.mock('@/lib/db',()=>({db:{user:{findUnique:mocks.userFindUnique},kycDocument:{findMany:mocks.kycDocumentFindMany},$transaction:mocks.transaction}}));
vi.mock('@/lib/rate-limit',()=>({rateLimit:mocks.rateLimit}));
vi.mock('@/lib/config/env',()=>({getServerConfiguration:()=>({kyc:{enabled:true,engine:'internal'}})}));
vi.mock('@/lib/kyc-verification',async importOriginal=>{
	const original=await importOriginal<typeof import('@/lib/kyc-verification')>();
	return {...original,validateKycImage:mocks.validateKycImage};
});
vi.mock('@/lib/private-storage',()=>({
	createPrivateObjectKey:mocks.createPrivateObjectKey,
	uploadPrivateObject:mocks.uploadPrivateObject,
	deletePrivateObject:mocks.deletePrivateObject,
	PrivateStorageError:class PrivateStorageError extends Error{status=503},
}));
vi.mock('@/lib/private-file-server',async importOriginal=>{
	const original=await importOriginal<typeof import('@/lib/private-file-server')>();
	return {...original,createPrivateFileKeyEnvelopeRows:mocks.createPrivateFileKeyEnvelopeRows};
});
vi.mock('@/lib/notifications',()=>({createNotification:mocks.createNotification,notifyActiveAdmins:mocks.notifyActiveAdmins}));
vi.mock('@/lib/kyc-email-outbox',()=>({enqueueKycEmail:mocks.enqueueKycEmail}));

import {POST} from '@/app/api/kyc/verification/route';

function submissionRequest(extra?:[string,string|File][]){
	const form=new FormData();
	form.set('documentCountry','US');
	form.set('documentType','PASSPORT');
	form.set('legalName','Customer Example');
	form.set('dateOfBirth','1990-01-01');
	form.set('documentExpiryDate','2030-01-01');
	form.set('consent','true');
	const encrypted=(name:string,sha256:string)=>({
		version:1,fileName:name,contentType:'image/png',originalSize:5,ownerIdentityId:'identity-1',
		ownerEnvelope:'A'.repeat(512),adminEnvelopes:[],sha256,
	});
	form.set('documentFront',new File([new Uint8Array(33)],'encrypted.enc',{type:'application/octet-stream'}));
	form.set('selfie',new File([new Uint8Array(33)],'encrypted.enc',{type:'application/octet-stream'}));
	form.set('privateFileEncryption',JSON.stringify({
		documentFront:encrypted('front.png','a'.repeat(64)),
		selfie:encrypted('selfie.png','b'.repeat(64)),
	}));
	for(const [key,value] of extra||[])form.append(key,value);
	return new Request('http://localhost/api/kyc/verification',{method:'POST',body:form});
}

describe('first-party KYC submission route',()=>{
	beforeEach(()=>{
		vi.clearAllMocks();
		mocks.requireUser.mockResolvedValue({id:'user-1'});
		mocks.rateLimit.mockReturnValue(undefined);
		vi.stubEnv('KYC_ENCRYPTION_KEY',Buffer.alloc(32,7).toString('base64'));
		mocks.userFindUnique.mockResolvedValue({id:'user-1',name:'Customer Example',country:'United States',phone:null,status:'ACTIVE',accountMode:'REAL',approvedTier:2,kycStatus:'PENDING',kycDocuments:[],kyc:{submittedAt:null}});
		mocks.kycDocumentFindMany.mockResolvedValue([]);
		mocks.caseFindFirst.mockResolvedValue(null);
		mocks.caseCreate.mockResolvedValue({id:'case-1'});
		mocks.caseUpdateMany.mockResolvedValue({count:1});
		mocks.eventCreate.mockResolvedValue({});
		mocks.draftDeleteMany.mockResolvedValue({count:1});
		mocks.tierRequestCreate.mockResolvedValue({id:'tier-request-1',status:'PENDING_REVIEW'});
		mocks.tierRequestFindFirst.mockResolvedValue(null);
		mocks.tierRequestUpdateMany.mockResolvedValue({count:1});
		mocks.tierRequestFindUniqueOrThrow.mockResolvedValue({id:'tier-request-1',status:'PENDING_REVIEW'});
		mocks.auditCreate.mockResolvedValue({});
		mocks.documentCreate.mockImplementation(async({data}:{data:{kind:string;documentSide:string}})=>({id:`${data.kind}-${data.documentSide}`}));
		mocks.validateKycImage.mockImplementation(async(_file:File,side:string)=>({bytes:Buffer.from(side),mime:'image/png',width:640,height:480,sha256:(side==='FRONT'?'a':'b').repeat(64)}));
		let key=0;
		mocks.createPrivateObjectKey.mockImplementation(()=>`user-1/${++key}.enc`);
		mocks.uploadPrivateObject.mockResolvedValue(undefined);
		mocks.deletePrivateObject.mockResolvedValue(true);
		mocks.createPrivateFileKeyEnvelopeRows.mockImplementation(async(ownerId:string,area:string,storageKey:string,metadata:{contentType:string;originalSize:number})=>[{
			ownerId,area,storageKey,recipientIdentityId:'identity-1',wrappedFileKey:'A'.repeat(512),contentType:metadata.contentType,originalSize:metadata.originalSize,
		}]);
		mocks.createNotification.mockResolvedValue({});
		mocks.notifyActiveAdmins.mockResolvedValue(undefined);
		mocks.enqueueKycEmail.mockResolvedValue(undefined);
		mocks.transaction.mockImplementation(async(callback:(tx:unknown)=>Promise<unknown>)=>callback({
			kycVerification:{findFirst:mocks.caseFindFirst,create:mocks.caseCreate,updateMany:mocks.caseUpdateMany},
			kycVerificationEvent:{create:mocks.eventCreate},
			kycDocument:{create:mocks.documentCreate},
			privateFileKeyEnvelope:{createMany:vi.fn()},
			kycVerificationDraft:{deleteMany:mocks.draftDeleteMany},
			tierUpgradeRequest:{create:mocks.tierRequestCreate,findFirst:mocks.tierRequestFindFirst,updateMany:mocks.tierRequestUpdateMany,findUniqueOrThrow:mocks.tierRequestFindUniqueOrThrow},
			auditLog:{create:mocks.auditCreate},
		}));
	});

	it('stores the identity images in private storage and submits the case for manual review',async()=>{
		const response=await POST(submissionRequest());
		const body=await response.json();

		expect(response.status).toBe(201);
		expect(body).toMatchObject({id:'case-1',status:'PENDING_REVIEW'});
		expect(mocks.uploadPrivateObject).toHaveBeenCalledTimes(2);
		expect(mocks.caseCreate).toHaveBeenCalledWith(expect.objectContaining({data:expect.objectContaining({
			status:'DRAFT',documentCountry:'US',documentType:'PASSPORT',consentVersion:'aurevia-verify-2026-11',
			identityDataCiphertext:expect.any(String),identityDataIv:expect.any(String),identityDataAuthTag:expect.any(String),
			assessment:expect.objectContaining({riskLevel:'MANUAL_REVIEW_REQUIRED'}),
		})}));
		expect(mocks.caseUpdateMany).toHaveBeenCalledTimes(3);
		expect(mocks.eventCreate).toHaveBeenCalledTimes(3);
		expect(mocks.createNotification).toHaveBeenCalledOnce();
		expect(mocks.notifyActiveAdmins).toHaveBeenCalledOnce();
		expect(mocks.enqueueKycEmail).toHaveBeenCalledWith(expect.anything(),'user-1','VERIFICATION_SUBMITTED','kyc-verification:case-1:submitted');
	});

	it('creates one pending Tier 2 request with audit and admin notification for an unapproved REAL account',async()=>{
		mocks.userFindUnique.mockResolvedValue({id:'user-1',name:'Customer Example',country:'United States',phone:null,status:'ACTIVE',accountMode:'REAL',approvedTier:1,kycStatus:'PENDING',kycDocuments:[],kyc:{submittedAt:null}});

		const response=await POST(submissionRequest());
		const body=await response.json();

		expect(response.status).toBe(201);
		expect(body.tierRequest).toMatchObject({id:'tier-request-1',status:'PENDING_REVIEW'});
		expect(mocks.tierRequestCreate).toHaveBeenCalledWith(expect.objectContaining({data:{userId:'user-1',currentTier:1,requestedTier:2}}));
		expect(mocks.auditCreate).toHaveBeenCalledWith(expect.objectContaining({data:expect.objectContaining({action:'TIER_UPGRADE_REQUESTED',entity:'TIER_REQUEST'})}));
		expect(mocks.notifyActiveAdmins).toHaveBeenCalledTimes(2);
	});

	it('rejects expired documents and exact duplicate evidence sets before storing files',async()=>{
		const expired=await POST(submissionRequest([['documentExpiryDate','2020-01-01']]));
		expect(expired.status).toBe(400);
		expect(mocks.uploadPrivateObject).not.toHaveBeenCalled();

		mocks.kycDocumentFindMany.mockResolvedValue([
			{verificationId:'prior-case',kind:'IDENTITY_DOCUMENT',documentSide:'FRONT',sha256:'a'.repeat(64)},
			{verificationId:'prior-case',kind:'SELFIE',documentSide:'SELFIE',sha256:'b'.repeat(64)},
		]);
		const duplicate=await POST(submissionRequest());
		expect(duplicate.status).toBe(409);
		expect(mocks.uploadPrivateObject).not.toHaveBeenCalled();
	});

	it('links a resubmission to the earlier case for final-decision-based retention',async()=>{
		mocks.caseFindFirst
			.mockResolvedValueOnce({status:'RESUBMISSION_REQUIRED'})
			.mockResolvedValueOnce({id:'case-prior',status:'RESUBMISSION_REQUIRED'});

		const response=await POST(submissionRequest());

		expect(response.status).toBe(201);
		expect(mocks.caseUpdateMany).toHaveBeenCalledWith(expect.objectContaining({where:{id:'case-prior',status:'RESUBMISSION_REQUIRED'},data:{status:'CANCELLED'}}));
		expect(mocks.caseCreate).toHaveBeenCalledWith(expect.objectContaining({data:expect.objectContaining({supersedesId:'case-prior'})}));
	});

	it('reopens the existing Tier 2 request when the user resubmits requested evidence',async()=>{
		mocks.userFindUnique.mockResolvedValue({id:'user-1',name:'Customer Example',country:'United States',phone:null,status:'ACTIVE',accountMode:'REAL',approvedTier:1,kycStatus:'NEEDS_CHANGES',kycDocuments:[],kyc:{submittedAt:null}});
		mocks.caseFindFirst
			.mockResolvedValueOnce({status:'RESUBMISSION_REQUIRED'})
			.mockResolvedValueOnce({id:'case-prior',status:'RESUBMISSION_REQUIRED'});
		mocks.tierRequestFindFirst.mockResolvedValue({id:'tier-request-1',status:'NEEDS_INFORMATION',updatedAt:new Date()});

		const response=await POST(submissionRequest());
		const body=await response.json();

		expect(response.status).toBe(201);
		expect(body.tierRequest).toMatchObject({id:'tier-request-1',status:'PENDING_REVIEW'});
		expect(mocks.tierRequestUpdateMany).toHaveBeenCalledWith(expect.objectContaining({
			where:expect.objectContaining({id:'tier-request-1',status:'NEEDS_INFORMATION'}),
			data:expect.objectContaining({status:'PENDING_REVIEW',adminReason:null}),
		}));
		expect(mocks.tierRequestCreate).not.toHaveBeenCalled();
	});

	it('rejects unknown client fields rather than accepting client-supplied case status',async()=>{
		const response=await POST(submissionRequest([['status','APPROVED']]));

		expect(response.status).toBe(400);
		expect(mocks.uploadPrivateObject).not.toHaveBeenCalled();
		expect(mocks.caseCreate).not.toHaveBeenCalled();
	});

	it('requires the authenticated customer profile before creating evidence',async()=>{
		mocks.userFindUnique.mockResolvedValue({id:'user-1',name:null,country:'United States',phone:null,status:'ACTIVE',accountMode:'REAL',approvedTier:1,kycStatus:'PENDING',kycDocuments:[],kyc:null});

		const response=await POST(submissionRequest());

		expect(response.status).toBe(409);
		expect(mocks.uploadPrivateObject).not.toHaveBeenCalled();
	});

	it('returns an actionable database-schema error without storing evidence',async()=>{
		mocks.kycDocumentFindMany.mockRejectedValueOnce(Object.assign(new Error('private database details'),{code:'P2021'}));
		const errorLog=vi.spyOn(console,'error').mockImplementation(()=>{});

		try{
			const response=await POST(submissionRequest());
			expect(response.status).toBe(503);
			expect(await response.json()).toMatchObject({error:expect.stringContaining('database schema needs an update')});
			expect(mocks.uploadPrivateObject).not.toHaveBeenCalled();
			expect(JSON.stringify(errorLog.mock.calls)).not.toContain('private database details');
			expect(JSON.stringify(errorLog.mock.calls)).toContain('P2021');
		}finally{errorLog.mockRestore()}
	});
});
