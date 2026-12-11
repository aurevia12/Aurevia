import {NextResponse} from 'next/server';
import {AccountMode,KycStatus,KycVerificationStatus,NotificationType,Prisma,TierUpgradeStatus,UserStatus} from '@prisma/client';
import {z,ZodError} from 'zod';
import {requireAdmin} from '@/lib/auth';
import {db} from '@/lib/db';
import {createNotification} from '@/lib/notifications';
import {getAccountTier,getTierProfileRequirements,validateTierThreeApproval,validateTierUpgradeApproval} from '@/lib/production-policy';
import {jsonSafe} from '@/lib/serializers';
import {enqueueKycEmail} from '@/lib/kyc-email-outbox';
import {queueTierThreeRequestAfterKycApproval} from '@/lib/kyc-tier-promotion';
import {kycDocumentRegistry} from '@/lib/kyc-verification';

const querySchema=z.object({
	page:z.coerce.number().int().min(1).default(1),
	search:z.string().trim().max(120).default(''),
	tier:z.coerce.number().int().min(1).max(3).optional(),
	status:z.nativeEnum(UserStatus).optional(),
});
const pageSize=50;
const reviewSchema=z.object({
	id:z.string().min(1),
	status:z.enum([TierUpgradeStatus.APPROVED,TierUpgradeStatus.REJECTED,TierUpgradeStatus.NEEDS_INFORMATION]),
	reason:z.string().trim().min(3).max(1000),
});
const finalStatuses:TierUpgradeStatus[]=[TierUpgradeStatus.APPROVED,TierUpgradeStatus.REJECTED];

export async function GET(request:Request){
	try{
		await requireAdmin();
		const params=Object.fromEntries(new URL(request.url).searchParams);
		const input=querySchema.parse(params);
		const accountWhere:Prisma.UserWhereInput={
			role:'USER',
			status:input.status??{notIn:['DELETED','CLOSED']},
			...(input.search?{OR:[
				{id:{contains:input.search,mode:'insensitive'}},
				{email:{contains:input.search,mode:'insensitive'}},
				{name:{contains:input.search,mode:'insensitive'}},
			]}:{}),
		};
		const [requests,users]=await Promise.all([
			db.tierUpgradeRequest.findMany({
				include:{user:{select:{id:true,name:true,email:true,accountMode:true,kycStatus:true,approvedTier:true,phone:true,phoneVerified:true,country:true,kyc:{select:{submittedAt:true,address:true}},kycDocuments:{where:{kind:{in:['IDENTITY_DOCUMENT','SELFIE','PROOF_OF_ADDRESS']}},select:{id:true,kind:true,status:true,filename:true,verificationId:true}},kycVerifications:{orderBy:{createdAt:'desc'},take:1,select:{id:true,status:true,documentType:true,submittedAt:true}}}},reviewedBy:{select:{id:true,name:true,email:true}}},
				orderBy:[{status:'asc'},{createdAt:'desc'}],
				take:200,
			}),
			db.user.findMany({
				where:accountWhere,
				select:{
					id:true,email:true,name:true,country:true,phone:true,phoneVerified:true,status:true,accountMode:true,approvedTier:true,kycStatus:true,createdAt:true,
					kyc:{select:{submittedAt:true,address:true}},
					kycDocuments:{where:{kind:{in:['IDENTITY_DOCUMENT','SELFIE','PROOF_OF_ADDRESS']}},select:{id:true,kind:true,status:true}},
					tierRequests:{orderBy:{createdAt:'desc'},take:5,select:{id:true,currentTier:true,requestedTier:true,status:true,adminReason:true,reviewedAt:true,createdAt:true,reviewedBy:{select:{name:true,email:true}}}},
				},
				orderBy:{createdAt:'desc'},
			}),
		]);
		const matchingAccounts=users.map(account=>{
			const requirements=getTierProfileRequirements(account);
			const tier=getAccountTier({accountMode:account.accountMode,kycStatus:account.kycStatus,verificationDocuments:account.kycDocuments.filter(document=>document.kind==='IDENTITY_DOCUMENT'&&document.status==='APPROVED').length,verificationSubmitted:!!account.kyc?.submittedAt,phoneVerified:account.phoneVerified,profileComplete:requirements.profileComplete,approvedTier:account.approvedTier});
			return {...account,currentTier:Number(tier.label.at(-1)),requirements:{...requirements,phoneVerified:account.phoneVerified,verificationSubmitted:!!account.kyc?.submittedAt,identityDocumentUploaded:account.kycDocuments.some(document=>document.kind==='IDENTITY_DOCUMENT'),identityDocumentApproved:account.kycDocuments.some(document=>document.kind==='IDENTITY_DOCUMENT'&&document.status==='APPROVED'),selfieApproved:account.kycDocuments.some(document=>document.kind==='SELFIE'&&document.status==='APPROVED'),proofOfAddressApproved:account.kycDocuments.some(document=>document.kind==='PROOF_OF_ADDRESS'&&document.status==='APPROVED'),identityApproved:account.kycStatus==='APPROVED'}};
		}).filter(account=>!input.tier||account.currentTier===input.tier);
		const total=matchingAccounts.length;
		const accounts=matchingAccounts.slice((input.page-1)*pageSize,input.page*pageSize);
		return NextResponse.json({requests,accounts,total,page:input.page,pageSize,totalPages:Math.ceil(total/pageSize)},{headers:{'Cache-Control':'private, no-store'}});
	}catch(error){
		if(error instanceof Error&&error.message==='UNAUTHORIZED')return NextResponse.json({error:'Unauthorized'},{status:401});
		if(error instanceof Error&&error.message==='FORBIDDEN')return NextResponse.json({error:'Forbidden'},{status:403});
		if(error instanceof ZodError)return NextResponse.json({error:'Invalid account search or filter values.'},{status:400});
		console.error('Administrator tier review queue could not be loaded.',{errorType:error instanceof Error?error.name:'UnknownError'});
		return NextResponse.json({error:'Tier review queue is temporarily unavailable.'},{status:503,headers:{'Cache-Control':'private, no-store'}});
	}
}

export async function PATCH(request:Request){
	try{
		const admin=await requireAdmin();
		const input=reviewSchema.parse(await request.json());
		const result=await db.$transaction(async tx=>{
			const current=await tx.tierUpgradeRequest.findUnique({where:{id:input.id}});
			if(!current)throw new Error('REQUEST_NOT_FOUND');
			if(finalStatuses.includes(current.status))throw new Error('REQUEST_ALREADY_FINAL');

			let profileState:{approvedTier:number;kycStatus:KycStatus}|null=null;
			let verification:{id:string;status:KycVerificationStatus;updatedAt:Date;documentType:string}|null=null;
			if(input.status===TierUpgradeStatus.APPROVED){
				const profile=await tx.user.findUniqueOrThrow({where:{id:current.userId},select:{id:true,role:true,status:true,accountMode:true,approvedTier:true,kycStatus:true,name:true,country:true,phone:true,phoneVerified:true,kyc:{select:{submittedAt:true,address:true}},kycDocuments:{where:{kind:{in:['IDENTITY_DOCUMENT','SELFIE','PROOF_OF_ADDRESS']}},select:{id:true,kind:true,documentSide:true,status:true}}}});
				profileState={approvedTier:profile.approvedTier,kycStatus:profile.kycStatus};
				if(profile.accountMode!==AccountMode.REAL||profile.role!=='USER'||profile.status!==UserStatus.ACTIVE)throw new Error('TIER_REQUIREMENTS_NOT_MET');
				const requirements=getTierProfileRequirements(profile);
				const approvedDocuments=profile.kycDocuments.filter(document=>document.kind==='IDENTITY_DOCUMENT'&&document.status==='APPROVED').length;
				const actualTier=Number(getAccountTier({accountMode:profile.accountMode,kycStatus:profile.kycStatus,verificationDocuments:approvedDocuments,verificationSubmitted:!!profile.kyc?.submittedAt,phoneVerified:profile.phoneVerified,profileComplete:requirements.profileComplete,approvedTier:profile.approvedTier}).label.at(-1));
				validateTierUpgradeApproval({requestCurrentTier:current.currentTier,requestedTier:current.requestedTier,currentTier:actualTier});
				if(current.requestedTier===2){
					if(!requirements.profileComplete)throw new Error('TIER_2_REQUIREMENTS_NOT_MET');
					if(profile.approvedTier>=2||profile.kycStatus==='APPROVED')throw new Error('TIER_REQUEST_STALE');
					verification=await tx.kycVerification.findFirst({
						where:{userId:current.userId,status:{in:['PENDING_REVIEW','NEEDS_REVIEW']}},
						orderBy:{createdAt:'desc'},
						select:{id:true,status:true,updatedAt:true,documentType:true},
					});
					if(!verification)throw new Error('TIER_2_REQUIREMENTS_NOT_MET');
					const documents=await tx.kycDocument.findMany({where:{verificationId:verification.id},select:{id:true,kind:true,documentSide:true,status:true}});
					const requiredSides=kycDocumentRegistry[verification.documentType as keyof typeof kycDocumentRegistry]?.sides;
					if(!requiredSides||!documents.some(document=>document.kind==='SELFIE')||requiredSides.some(side=>!documents.some(document=>document.kind==='IDENTITY_DOCUMENT'&&document.documentSide===side))||documents.some(document=>['REJECTED','RESUBMISSION_REQUIRED'].includes(document.status)))throw new Error('TIER_2_REQUIREMENTS_NOT_MET');
				}else if(current.requestedTier===3){
					validateTierThreeApproval({
						profileComplete:requirements.profileComplete,
						kycStatus:profile.kycStatus,
						approvedIdentityDocument:approvedDocuments,
						approvedProofOfAddress:profile.kycDocuments.filter(document=>document.kind==='PROOF_OF_ADDRESS'&&document.status==='APPROVED').length,
						addressProvided:Boolean(profile.kyc?.address?.trim()),
					});
				}else{
					throw new Error('TIER_REQUEST_STALE');
				}
			}else if(current.requestedTier===2&&input.status===TierUpgradeStatus.REJECTED){
				verification=await tx.kycVerification.findFirst({
					where:{userId:current.userId,status:{in:['PENDING_REVIEW','NEEDS_REVIEW']}},
					orderBy:{createdAt:'desc'},
					select:{id:true,status:true,updatedAt:true,documentType:true},
				});
			}else if(current.requestedTier===2&&input.status===TierUpgradeStatus.NEEDS_INFORMATION){
				verification=await tx.kycVerification.findFirst({
					where:{userId:current.userId,status:{in:['PENDING_REVIEW','NEEDS_REVIEW']}},
					orderBy:{createdAt:'desc'},
					select:{id:true,status:true,updatedAt:true,documentType:true},
				});
			}
			if(current.requestedTier===2&&verification&&input.status!==TierUpgradeStatus.APPROVED){
				const profile=await tx.user.findUniqueOrThrow({where:{id:current.userId},select:{approvedTier:true,kycStatus:true}});
				if(profile.approvedTier>=2||profile.kycStatus==='APPROVED')throw new Error('TIER_REQUEST_STALE');
				profileState={approvedTier:profile.approvedTier,kycStatus:profile.kycStatus};
			}
			if(current.requestedTier===2&&input.status!==TierUpgradeStatus.APPROVED&&!verification){
				throw new Error('TIER_2_REQUIREMENTS_NOT_MET');
			}

			const now=new Date();
			const changed=await tx.tierUpgradeRequest.updateMany({
				where:{id:current.id,status:current.status,updatedAt:current.updatedAt},
				data:{status:input.status,adminReason:input.reason,reviewedById:admin.id,reviewedAt:input.status===TierUpgradeStatus.NEEDS_INFORMATION?null:now},
			});
			if(changed.count!==1)throw new Error('REQUEST_CHANGED');

			let tier3RequestCreated=false;
			if(current.requestedTier===2&&verification&&(input.status===TierUpgradeStatus.APPROVED||input.status===TierUpgradeStatus.REJECTED||input.status===TierUpgradeStatus.NEEDS_INFORMATION)){
				const approved=input.status===TierUpgradeStatus.APPROVED;
				const rejected=input.status===TierUpgradeStatus.REJECTED;
				const nextVerificationStatus=approved?'APPROVED':rejected?'REJECTED':'RESUBMISSION_REQUIRED';
				const nextKycStatus=approved?'APPROVED':rejected?'REJECTED':'NEEDS_CHANGES';
				const caseChanged=await tx.kycVerification.updateMany({
					where:{id:verification.id,status:verification.status,updatedAt:verification.updatedAt},
					data:{status:nextVerificationStatus,reviewedById:admin.id,assignedToId:admin.id,reviewedAt:now,decisionReason:input.reason},
				});
				if(caseChanged.count!==1)throw new Error('REQUEST_CHANGED');
				await tx.kycDocument.updateMany({
					where:{verificationId:verification.id,status:{in:['SUBMITTED','UNDER_REVIEW']}},
					data:{status:approved?'APPROVED':rejected?'REJECTED':'RESUBMISSION_REQUIRED',reviewedAt:now,reviewNote:approved?null:input.reason},
				});
				await tx.kycProfile.updateMany({where:{userId:current.userId},data:{reviewedAt:now,reviewNote:approved?null:input.reason}});
				const userChanged=await tx.user.updateMany({
					where:{id:current.userId,status:UserStatus.ACTIVE,role:'USER',accountMode:AccountMode.REAL,approvedTier:profileState?.approvedTier,kycStatus:profileState?.kycStatus},
					data:{kycStatus:nextKycStatus,...(approved?{approvedTier:2,verifiedAt:now}:{verifiedAt:null})},
				});
				if(userChanged.count!==1)throw new Error('TIER_REQUEST_STALE');
				await tx.kycVerificationEvent.create({data:{
					verificationId:verification.id,actorId:admin.id,fromStatus:verification.status,toStatus:nextVerificationStatus,
					action:input.status,reason:input.reason,
				}});
				await tx.auditLog.create({data:{
					actorId:admin.id,action:`KYC_VERIFICATION_${input.status}`,entity:'KYC_VERIFICATION',entityId:verification.id,
					metadata:{userId:current.userId,fromStatus:verification.status,toStatus:nextVerificationStatus,tierRequestId:current.id,reason:input.reason},
				}});
				const emailEvent=approved?'VERIFICATION_APPROVED':rejected?'VERIFICATION_REJECTED':'VERIFICATION_RESUBMISSION';
				await enqueueKycEmail(tx,current.userId,emailEvent,`kyc-verification:${verification.id}:${emailEvent.toLowerCase()}`);
				if(!approved)await createNotification(tx,{
					userId:current.userId,type:NotificationType.KYC,
					title:rejected?'Identity verification rejected':'Identity evidence needs an update',
					message:input.reason,
					dedupeKey:`kyc-verification:${verification.id}:${nextVerificationStatus}`,
					actionUrl:'/kyc',
				});
				if(approved)tier3RequestCreated=await queueTierThreeRequestAfterKycApproval(tx,{userId:current.userId,verificationId:verification.id,administratorId:admin.id});
			}
			if(input.status===TierUpgradeStatus.APPROVED&&current.requestedTier===3){
				const promoted=await tx.user.updateMany({
					where:{id:current.userId,status:UserStatus.ACTIVE,role:'USER',accountMode:AccountMode.REAL,approvedTier:current.currentTier,kycStatus:'APPROVED'},
					data:{approvedTier:3},
				});
				if(promoted.count!==1)throw new Error('TIER_REQUEST_STALE');
			}
			const updated=await tx.tierUpgradeRequest.findUniqueOrThrow({where:{id:current.id}});
			await tx.auditLog.create({data:{actorId:admin.id,action:'TIER_REQUEST_REVIEWED',entity:'TIER_REQUEST',entityId:current.id,metadata:{userId:current.userId,previousTier:current.currentTier,newTier:input.status===TierUpgradeStatus.APPROVED?current.requestedTier:current.currentTier,status:input.status,reason:input.reason}}});
			const tierLabel=`Tier ${current.requestedTier}`;
			const title=input.status==='APPROVED'?`${tierLabel} upgrade approved`:input.status==='REJECTED'?`${tierLabel} request rejected`:input.status==='NEEDS_INFORMATION'?'More information requested':'Tier request reviewed';
			const message=input.status==='APPROVED'?`Your profile and ${tierLabel} requirements are approved. Your account access has been updated.`:input.status==='REJECTED'?`Your ${tierLabel} request was rejected. Your restricted access remains unchanged. Admin reason: ${input.reason}`:`An administrator updated your ${tierLabel} request: ${input.reason}`;
			await createNotification(tx,{userId:current.userId,type:NotificationType.ACCOUNT,title,message,dedupeKey:`tier-request:${current.id}:${input.status}:${updated.updatedAt.toISOString()}`,relatedEntity:'TIER_REQUEST',relatedId:current.id,actionUrl:'/tier'});
			return {...updated,tier3RequestCreated};
		});
		return NextResponse.json(jsonSafe(result),{headers:{'Cache-Control':'private, no-store'}});
	}catch(error){
		if(error instanceof Error&&['UNAUTHORIZED','FORBIDDEN'].includes(error.message))return NextResponse.json({error:'Forbidden'},{status:403});
		if(error instanceof ZodError)return NextResponse.json({error:'Select an allowed review outcome and provide a reason.'},{status:400});
		if(error instanceof Error&&error.message==='REQUEST_NOT_FOUND')return NextResponse.json({error:'Tier request not found.'},{status:404});
		if(error instanceof Error&&error.message==='REQUEST_ALREADY_FINAL')return NextResponse.json({error:'This tier request has already been finalized.'},{status:409});
		if(error instanceof Error&&error.message==='REQUEST_CHANGED')return NextResponse.json({error:'This request changed during review. Refresh the queue before deciding.'},{status:409});
		if(error instanceof Error&&error.message==='TIER_REQUEST_STALE')return NextResponse.json({error:'The account tier changed after this request. Refresh the review queue before deciding.'},{status:409});
		if(error instanceof Error&&error.message==='TIER_REQUIREMENTS_NOT_MET')return NextResponse.json({error:'This account is unavailable or not eligible for tier approval.'},{status:409});
		if(error instanceof Error&&error.message==='TIER_2_REQUIREMENTS_NOT_MET')return NextResponse.json({error:'Tier 2 approval requires the completed profile and all required pending identity evidence.'},{status:409});
		if(error instanceof Error&&error.message==='TIER_3_REQUIREMENTS_NOT_MET')return NextResponse.json({error:'Tier 3 approval requires a complete profile, administrator-approved Aurevia Verify identity review, a residential address, and approved proof of address.'},{status:409});
		console.error('Administrator tier review failed.',{errorType:error instanceof Error?error.name:'UnknownError'});
		return NextResponse.json({error:'Unable to update the tier request.'},{status:503});
	}
}
