import {AccountMode,NotificationType,Prisma,TierUpgradeStatus} from '@prisma/client';
import {createNotification,notifyActiveAdmins} from '@/lib/notifications';
import {getTierProfileRequirements,validateTierThreeApproval} from '@/lib/production-policy';

const openStatuses=[TierUpgradeStatus.PENDING_REVIEW,TierUpgradeStatus.NEEDS_INFORMATION];

export async function queueTierThreeRequestAfterKycApproval(
	tx:Prisma.TransactionClient,
	input:{userId:string;verificationId:string;administratorId:string},
){
	const [verification,user,caseDocuments]=await Promise.all([
		tx.kycVerification.findFirst({where:{id:input.verificationId,userId:input.userId,status:'APPROVED'},select:{id:true}}),
		tx.user.findUnique({where:{id:input.userId},select:{
			id:true,role:true,status:true,accountMode:true,approvedTier:true,kycStatus:true,name:true,country:true,phone:true,
			kyc:{select:{address:true}},
			kycDocuments:{where:{kind:'PROOF_OF_ADDRESS'},select:{status:true}},
		}}),
		tx.kycDocument.findMany({where:{verificationId:input.verificationId,status:'APPROVED'},select:{kind:true}}),
	]);
	if(!verification||!user||user.role!=='USER'||user.status!=='ACTIVE'||user.accountMode!==AccountMode.REAL||user.kycStatus!=='APPROVED'||user.approvedTier!==2)return false;
	if(!caseDocuments.some(document=>document.kind==='IDENTITY_DOCUMENT')||!caseDocuments.some(document=>document.kind==='SELFIE'))return false;
	const profileRequirements=getTierProfileRequirements(user);
	if(!profileRequirements.profileComplete)return false;
	const approvedProofOfAddress=user.kycDocuments.filter(document=>document.status==='APPROVED').length;
	try{
		validateTierThreeApproval({
			profileComplete:profileRequirements.profileComplete,
			kycStatus:user.kycStatus,
			approvedIdentityDocument:caseDocuments.filter(document=>document.kind==='IDENTITY_DOCUMENT').length,
			approvedProofOfAddress,
			addressProvided:Boolean(user.kyc?.address?.trim()),
		});
	}catch(error){
		if(error instanceof Error&&error.message==='TIER_3_REQUIREMENTS_NOT_MET')return false;
		throw error;
	}

	const existing=await tx.tierUpgradeRequest.findFirst({
		where:{userId:user.id,status:{in:openStatuses}},
		select:{id:true,requestedTier:true},
	});
	if(existing)return false;

	const request=await tx.tierUpgradeRequest.create({
		data:{userId:user.id,currentTier:2,requestedTier:3},
	});
	await tx.auditLog.create({data:{
		actorId:input.administratorId,
		action:'TIER_UPGRADE_REQUESTED',
		entity:'TIER_REQUEST',
		entityId:request.id,
		metadata:{userId:user.id,currentTier:2,requestedTier:3,source:'KYC_REQUIREMENTS_COMPLETED',verificationId:verification.id},
	}});
	await createNotification(tx,{
		userId:user.id,
		type:NotificationType.ACCOUNT,
		title:'Tier 3 review requested',
		message:'Your approved identity review and proof of address meet the Tier 3 requirements. Your account is awaiting a separate administrator decision.',
		dedupeKey:`tier-request:${request.id}:user`,
		relatedEntity:'TIER_REQUEST',
		relatedId:request.id,
		actionUrl:'/tier',
	});
	await notifyActiveAdmins(tx,{
		type:NotificationType.ACCOUNT,
		title:'Tier 3 review requested',
		message:'A user completed the Tier 3 requirements and is awaiting final administrator review.',
		dedupeKey:`tier-request:${request.id}:admin`,
		relatedEntity:'TIER_REQUEST',
		relatedId:request.id,
		actionUrl:'/admin/tiers',
	});
	return true;
}
