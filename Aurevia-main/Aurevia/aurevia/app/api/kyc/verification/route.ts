import {AccountMode,NotificationType,Prisma,TierUpgradeStatus} from '@prisma/client';
import {Country} from 'country-state-city';
import {NextResponse} from 'next/server';
import {requireUser} from '@/lib/auth';
import {db} from '@/lib/db';
import {createNotification,notifyActiveAdmins} from '@/lib/notifications';
import {enqueueKycEmail} from '@/lib/kyc-email-outbox';
import {createManualReviewAssessment,kycConsentVersion,kycDocumentRegistry,kycRegistryVersion,KycDocumentType,KycInputError,KycImageSide,maxKycImageBytes} from '@/lib/kyc-verification';
import {decryptKycIdentityInformation,encryptKycIdentityInformation,parseKycIdentityInformation,type KycIdentityInformation} from '@/lib/kyc-identity';
import {createPrivateObjectKey,deletePrivateObject,PrivateStorageError,uploadPrivateObject} from '@/lib/private-storage';
import {createPrivateFileKeyEnvelopeRows,parsePrivateFileUploadMetadata,PrivateFileEncryptionError,type PrivateFileKeyEnvelopeRow} from '@/lib/private-file-server';
import {getTierProfileRequirements} from '@/lib/production-policy';
import {rateLimit} from '@/lib/rate-limit';
import {getServerConfiguration} from '@/lib/config/env';

const maxRequestBytes=3*maxKycImageBytes+1024*1024;
const allowedTypes=(Object.keys(kycDocumentRegistry) as KycDocumentType[]).filter(type=>kycDocumentRegistry[type].enabled);

async function readBoundedFormData(request:Request){
	const declaredLength=request.headers.get('content-length');
	if(declaredLength!==null){
		const length=Number(declaredLength);
		if(!Number.isSafeInteger(length)||length<0)throw new KycInputError('The upload request is invalid.');
		if(length>maxRequestBytes)throw new KycInputError(`The combined image uploads must be ${Math.floor(maxRequestBytes/(1024*1024))} MB or smaller.`,413);
	}
	if(!request.body)throw new KycInputError('The upload request is empty.');
	const reader=request.body.getReader();
	const chunks:Uint8Array[]=[];
	let size=0;
	while(true){
		const {done,value}=await reader.read();
		if(done)break;
		size+=value.byteLength;
		if(size>maxRequestBytes){
			await reader.cancel();
			throw new KycInputError(`The combined image uploads must be ${Math.floor(maxRequestBytes/(1024*1024))} MB or smaller.`,413);
		}
		chunks.push(value);
	}
	const headers=new Headers(request.headers);
	headers.delete('content-length');
	try{
		return await new Request(request.url,{method:'POST',headers,body:Buffer.concat(chunks)}).formData();
	}catch{
		throw new KycInputError('The upload request could not be read.');
	}
}

export async function GET(){
	try{
		const user=await requireUser();
		const activeUser=await db.user.findUnique({where:{id:user.id},select:{status:true,accountMode:true}});
		if(!activeUser||activeUser.status!=='ACTIVE')return NextResponse.json({error:'This account is unavailable.'},{status:403});
		if(activeUser.accountMode!==AccountMode.REAL)return NextResponse.json({error:'Identity verification is available in REAL mode only.'},{status:403});
		const verifications=await db.kycVerification.findMany({
			where:{userId:user.id},
			orderBy:{createdAt:'desc'},
			take:10,
			select:{
				id:true,status:true,documentCountry:true,documentType:true,registryVersion:true,consentAt:true,
				submittedAt:true,processedAt:true,reviewedAt:true,decisionReason:true,assessment:true,createdAt:true,
				identityDataCiphertext:true,identityDataIv:true,identityDataAuthTag:true,
				documents:{select:{id:true,kind:true,documentSide:true,filename:true,mimeType:true,size:true,status:true,uploadedAt:true,reviewedAt:true,reviewNote:true}},
				events:{select:{fromStatus:true,toStatus:true,action:true,reason:true,createdAt:true},orderBy:{createdAt:'asc'}},
			},
			});
		const safeVerifications=verifications.map(({identityDataCiphertext,identityDataIv,identityDataAuthTag,...verification})=>({
			...verification,
			identityInformation:identityDataCiphertext&&identityDataIv&&identityDataAuthTag
				?decryptKycIdentityInformation({identityDataCiphertext,identityDataIv,identityDataAuthTag})
				:null,
		}));
		return NextResponse.json({
			registry:allowedTypes.map(type=>({type,label:kycDocumentRegistry[type].label,sides:kycDocumentRegistry[type].sides,expiryRequired:kycDocumentRegistry[type].expiryRequired})),
			verifications:safeVerifications,
		},{headers:{'Cache-Control':'private, no-store'}});
	}catch(error){
		const unauthorized=error instanceof Error&&error.message==='UNAUTHORIZED';
		const errorCode=error&&typeof error==='object'&&'code'in error&&typeof error.code==='string'?error.code:null;
		if(!unauthorized)console.error('KYC verification status could not be loaded.',{errorType:error instanceof Error?error.name:'UnknownError',...(errorCode?{errorCode}:{})});
		const schemaUnavailable=errorCode==='P2021'||errorCode==='P2022';
		return NextResponse.json({error:unauthorized?'Unauthorized':schemaUnavailable?'Identity verification is unavailable because the application database schema needs an update. Contact support.':'Unable to load verification status.'},{status:unauthorized?401:503,headers:{'Cache-Control':'private, no-store'}});
	}
}

export async function POST(request:Request){
	const uploadedObjects:{ownerId:string;key:string}[]=[];
	try{
		const user=await requireUser();
		rateLimit(`kyc-verification-submit:${user.id}`,3,60*60_000);
		const kycConfiguration=getServerConfiguration().kyc;
		if(!kycConfiguration.enabled||kycConfiguration.engine!=='internal')return NextResponse.json({error:'Aurevia Verify is temporarily unavailable.'},{status:503});
		const form=await readBoundedFormData(request);
		const seenFields=new Set<string>();
		const allowedFields=new Set(['documentCountry','documentType','legalName','dateOfBirth','documentExpiryDate','consent','documentFront','documentBack','selfie','privateFileEncryption']);
		for(const [field] of form.entries()){
			if(!allowedFields.has(field)||seenFields.has(field))throw new KycInputError('The upload request contains invalid fields.');
			seenFields.add(field);
		}
		const countryCode=String(form.get('documentCountry')||'').trim().toUpperCase();
		const documentType=String(form.get('documentType')||'') as KycDocumentType;
		if(!/^[A-Z]{2}$/.test(countryCode)||!Country.getAllCountries().some(country=>country.isoCode===countryCode))throw new KycInputError('Select a valid document-issuing country.');
		if(!Object.hasOwn(kycDocumentRegistry,documentType)||!kycDocumentRegistry[documentType].enabled)throw new KycInputError('Select a document type currently enabled for Aurevia Verify.');
		if(form.get('consent')!=='true')throw new KycInputError('Consent is required before submitting identity evidence.');
		const requirements=kycDocumentRegistry[documentType];
		let identityInformation:KycIdentityInformation;
		try{
			identityInformation=parseKycIdentityInformation({
				legalName:form.get('legalName'),
				dateOfBirth:form.get('dateOfBirth'),
				documentExpiryDate:form.get('documentExpiryDate'),
				expiryRequired:requirements.expiryRequired,
			});
		}catch(error){
			const message=error instanceof Error?error.message:'';
			const userMessage=message==='KYC_LEGAL_NAME_INVALID'?'Enter your legal name as it appears on the identity document.'
				:message==='KYC_DATE_OF_BIRTH_INVALID'?'Enter a valid date of birth in the past.'
				:message==='KYC_DOCUMENT_EXPIRY_REQUIRED'?'Enter the document expiry date.'
				:message==='KYC_DOCUMENT_EXPIRED'?'The identity document is expired or has an invalid expiry date.'
				:'Identity details are invalid.';
			throw new KycInputError(userMessage);
		}
		const encryptedIdentityInformation=encryptKycIdentityInformation(identityInformation);
		const inputFiles:{side:KycImageSide;field:string;file:File}[]=[];
		for(const side of requirements.sides){
			const field=side==='FRONT'?'documentFront':'documentBack';
			const file=form.get(field);
			if(!(file instanceof File))throw new KycInputError(`A ${side.toLowerCase()} document image is required.`);
			inputFiles.push({side,field,file});
		}
		if(documentType==='PASSPORT'&&form.get('documentBack') instanceof File)throw new KycInputError('A back image is not required for passports.');
		const selfie=form.get('selfie');
		if(!(selfie instanceof File))throw new KycInputError('A live selfie capture is required.');
		inputFiles.push({side:'SELFIE',field:'selfie',file:selfie});
		const manifestValue=form.get('privateFileEncryption');
		if(typeof manifestValue!=='string')throw new KycInputError('Encrypt identity images in your browser before submitting.');
		let manifest:Record<string,unknown>;
		try{
			const parsed:unknown=JSON.parse(manifestValue);
			if(!parsed||typeof parsed!=='object'||Array.isArray(parsed))throw new Error('Invalid manifest.');
			manifest=parsed as Record<string,unknown>;
		}catch{throw new KycInputError('Encrypted identity file metadata is invalid.')}
		if(Object.keys(manifest).length!==inputFiles.length||inputFiles.some(item=>!Object.hasOwn(manifest,item.field))){
			throw new KycInputError('Encrypted identity file metadata does not match the submitted images.');
		}
		const validated=await Promise.all(inputFiles.map(async item=>{
			if(item.file.type!=='application/octet-stream'||!item.file.name.endsWith('.enc')){
				throw new KycInputError('Identity images must be encrypted in your browser before upload.',415);
			}
			const metadata=parsePrivateFileUploadMetadata(manifest[item.field],'kyc',item.file.size);
			if(!metadata.sha256||!['image/jpeg','image/png','image/webp'].includes(metadata.contentType)
				||metadata.originalSize>maxKycImageBytes){
				throw new KycInputError('Encrypted identity image metadata is invalid.');
			}
			return {...item,metadata,mime:metadata.contentType,sha256:metadata.sha256,bytes:Buffer.from(await item.file.arrayBuffer())};
		}));
		if(validated.reduce((sum,item)=>sum+item.metadata.originalSize,0)>3*maxKycImageBytes){
			throw new KycInputError(`The combined image uploads must be ${Math.floor(3*maxKycImageBytes/(1024*1024))} MB or smaller.`,413);
		}

		const current=await db.user.findUnique({where:{id:user.id},select:{id:true,name:true,country:true,phone:true,status:true,accountMode:true,approvedTier:true,kycStatus:true,kycDocuments:{select:{id:true}},kyc:{select:{submittedAt:true}}}});
		if(!current||current.status!=='ACTIVE')return NextResponse.json({error:'This account is unavailable.'},{status:403});
		if(current.accountMode!==AccountMode.REAL)return NextResponse.json({error:'Identity verification is available in REAL mode only.'},{status:403});
		if(current.approvedTier>=3)return NextResponse.json({error:'Your account has already reached Tier 3.'},{status:409});
		if(!getTierProfileRequirements(current).profileComplete)return NextResponse.json({error:'Complete your name and country in Profile before submitting identity verification.'},{status:409});
		if(current.kycDocuments.length+inputFiles.length>30)return NextResponse.json({error:'The account document limit has been reached.'},{status:409});

		if(new Set(validated.map(item=>item.sha256)).size!==validated.length)throw new KycInputError('Upload a separate image for each required document side and selfie.');
		const matchingDocuments=await db.kycDocument.findMany({
			where:{userId:user.id,verificationId:{not:null},sha256:{in:validated.map(item=>item.sha256)}},
			select:{verificationId:true,kind:true,documentSide:true,sha256:true},
		});
		const submittedFingerprints=validated.map(item=>`${item.side==='SELFIE'?'SELFIE':'IDENTITY_DOCUMENT'}:${item.side}:${item.sha256}`).sort();
		const fingerprintsByCase=new Map<string,string[]>();
		for(const document of matchingDocuments){
			if(!document.verificationId||!document.sha256)continue;
			const fingerprints=fingerprintsByCase.get(document.verificationId)||[];
			fingerprints.push(`${document.kind}:${document.documentSide}:${document.sha256}`);
			fingerprintsByCase.set(document.verificationId,fingerprints);
		}
		if([...fingerprintsByCase.values()].some(fingerprints=>fingerprints.length===submittedFingerprints.length&&fingerprints.sort().every((value,index)=>value===submittedFingerprints[index]))){
			throw new KycInputError('This exact evidence set was already submitted. Review the existing case or update the evidence before resubmitting.',409);
		}
		const keyEnvelopeRows:PrivateFileKeyEnvelopeRow[]=[];
		for(const item of validated){
			const key=createPrivateObjectKey('kyc',user.id,'application/octet-stream');
			uploadedObjects.push({ownerId:user.id,key});
			keyEnvelopeRows.push(...await createPrivateFileKeyEnvelopeRows(user.id,'kyc',key,item.metadata));
			await uploadPrivateObject('kyc',user.id,key,item.bytes,'application/octet-stream');
		}

		const now=new Date();
		const result=await db.$transaction(async tx=>{
			const latest=await tx.kycVerification.findFirst({where:{userId:user.id},orderBy:{createdAt:'desc'},select:{status:true}});
			if(latest?.status==='APPROVED')throw new Error('VERIFICATION_ALREADY_APPROVED');
			if(current.approvedTier>=2&&current.kycStatus==='APPROVED')throw new Error('TIER_2_ALREADY_APPROVED');
			const active=await tx.kycVerification.findFirst({
				where:{userId:user.id,status:{in:['DRAFT','SUBMITTED','PROCESSING','PENDING_REVIEW','NEEDS_REVIEW','RESUBMISSION_REQUIRED']}},
				orderBy:{createdAt:'desc'},
				select:{id:true,status:true},
			});
			if(active&&active.status!=='RESUBMISSION_REQUIRED')throw new Error('VERIFICATION_ALREADY_ACTIVE');
			if(active){
				const changed=await tx.kycVerification.updateMany({where:{id:active.id,status:'RESUBMISSION_REQUIRED'},data:{status:'CANCELLED'}});
				if(changed.count!==1)throw new Error('VERIFICATION_ALREADY_ACTIVE');
				await tx.kycVerificationEvent.create({data:{verificationId:active.id,fromStatus:'RESUBMISSION_REQUIRED',toStatus:'CANCELLED',action:'SUPERSEDED_BY_RESUBMISSION',actorId:user.id}});
			}
			const verification=await tx.kycVerification.create({data:{
				userId:user.id,
				supersedesId:active?.id||null,
				status:'DRAFT',
				documentCountry:countryCode,
				documentType,
				...encryptedIdentityInformation,
				registryVersion:kycRegistryVersion,
				consentVersion:kycConsentVersion,
				consentAt:now,
				assessment:createManualReviewAssessment(),
			}});
			const documents=await Promise.all(validated.map(async(item,index)=>{
				const key=uploadedObjects[index].key;
				const filename=item.metadata.fileName.replace(/[\u0000-\u001f\u007f]/g,'').slice(0,255)||`${item.side.toLowerCase()}.${item.mime.split('/')[1]}`;
				return tx.kycDocument.create({data:{
					userId:user.id,
					verificationId:verification.id,
					kind:item.side==='SELFIE'?'SELFIE':'IDENTITY_DOCUMENT',
					documentSide:item.side,
					filename,
					storageKey:key,
					mimeType:item.mime,
					size:item.metadata.originalSize,
					sha256:item.sha256,
					status:'SUBMITTED',
				},select:{id:true,kind:true,documentSide:true}});
			}));
			await tx.privateFileKeyEnvelope.createMany({data:keyEnvelopeRows});
			await tx.kycVerificationEvent.create({data:{verificationId:verification.id,fromStatus:'DRAFT',toStatus:'SUBMITTED',action:'USER_SUBMITTED',actorId:user.id}});
			const submitted=await tx.kycVerification.updateMany({where:{id:verification.id,status:'DRAFT'},data:{status:'SUBMITTED',submittedAt:now}});
			if(submitted.count!==1)throw new Error('VERIFICATION_STATE_CHANGED');
			const processing=await tx.kycVerification.updateMany({where:{id:verification.id,status:'SUBMITTED'},data:{status:'PROCESSING'}});
			if(processing.count!==1)throw new Error('VERIFICATION_STATE_CHANGED');
			await tx.kycVerificationEvent.create({data:{verificationId:verification.id,fromStatus:'SUBMITTED',toStatus:'PROCESSING',action:'BASIC_FILE_VALIDATION'}});
			const reviewed=await tx.kycVerification.updateMany({where:{id:verification.id,status:'PROCESSING'},data:{status:'PENDING_REVIEW',processedAt:now}});
			if(reviewed.count!==1)throw new Error('VERIFICATION_STATE_CHANGED');
			await tx.kycVerificationEvent.create({data:{verificationId:verification.id,fromStatus:'PROCESSING',toStatus:'PENDING_REVIEW',action:'AUTOMATED_ASSESSMENT_UNAVAILABLE'}});
			await tx.kycVerificationDraft.deleteMany({where:{userId:user.id}});
			let tierRequest:null|{id:string;status:TierUpgradeStatus}=null;
			if(current.approvedTier<2){
				const existingRequest=await tx.tierUpgradeRequest.findFirst({
					where:{userId:user.id,requestedTier:2,status:{in:['PENDING_REVIEW','NEEDS_INFORMATION']}},
					select:{id:true,status:true,updatedAt:true},
				});
				if(existingRequest?.status===TierUpgradeStatus.NEEDS_INFORMATION){
					const reopened=await tx.tierUpgradeRequest.updateMany({
						where:{id:existingRequest.id,status:TierUpgradeStatus.NEEDS_INFORMATION,updatedAt:existingRequest.updatedAt},
						data:{status:TierUpgradeStatus.PENDING_REVIEW,adminReason:null,reviewedById:null,reviewedAt:null},
					});
					if(reopened.count!==1)throw new Error('TIER_REQUEST_CHANGED');
					tierRequest=await tx.tierUpgradeRequest.findUniqueOrThrow({where:{id:existingRequest.id},select:{id:true,status:true}});
				}else if(existingRequest){
					throw new Error('TIER_REQUEST_ALREADY_ACTIVE');
				}else{
					tierRequest=await tx.tierUpgradeRequest.create({
						data:{userId:user.id,currentTier:1,requestedTier:2},
						select:{id:true,status:true},
					});
				}
				await tx.auditLog.create({data:{
					actorId:user.id,
					action:existingRequest?'TIER_REQUEST_RESUBMITTED':'TIER_UPGRADE_REQUESTED',
					entity:'TIER_REQUEST',
					entityId:tierRequest.id,
					metadata:{userId:user.id,currentTier:1,requestedTier:2,source:'KYC_SUBMISSION',verificationId:verification.id},
				}});
			}
			const dedupeKey=`kyc-verification:${verification.id}:submitted`;
			await createNotification(tx,{userId:user.id,type:NotificationType.KYC,title:'Identity verification submitted',message:'Your identity documents and selfie were received. Automated OCR and liveness analysis are not available, so an administrator will review your submission.',dedupeKey,actionUrl:'/kyc'});
			await notifyActiveAdmins(tx,{type:NotificationType.KYC,title:'Identity verification awaiting review',message:`A first-party identity verification case (${verification.id}) requires manual review. Automated biometric checks are unavailable.`,dedupeKey:`${dedupeKey}:admin`,relatedEntity:'KYC_VERIFICATION',relatedId:verification.id,actionUrl:'/admin/kyc'});
			if(tierRequest){
				await createNotification(tx,{userId:user.id,type:NotificationType.ACCOUNT,title:'Tier 2 review requested',message:'Your completed profile and identity documents were submitted. Tier 2 will activate automatically after administrator approval.',dedupeKey:`tier-request:${tierRequest.id}:user:${verification.id}`,relatedEntity:'TIER_REQUEST',relatedId:tierRequest.id,actionUrl:'/tier'});
				await notifyActiveAdmins(tx,{type:NotificationType.ACCOUNT,title:'Tier 2 review requested',message:'A user completed the Tier 2 profile and identity requirements and is awaiting final administrator review.',dedupeKey:`tier-request:${tierRequest.id}:admin:${verification.id}`,relatedEntity:'TIER_REQUEST',relatedId:tierRequest.id,actionUrl:'/admin/tiers'});
			}
			await tx.auditLog.create({data:{
				actorId:user.id,
				action:'KYC_VERIFICATION_SUBMITTED',
				entity:'KYC_VERIFICATION',
				entityId:verification.id,
				metadata:{userId:user.id,tierRequestId:tierRequest?.id??null},
			}});
			await enqueueKycEmail(tx,user.id,'VERIFICATION_SUBMITTED',dedupeKey);
			return {id:verification.id,status:'PENDING_REVIEW',documents,tierRequest};
		},{isolationLevel:Prisma.TransactionIsolationLevel.Serializable});
		return NextResponse.json(result,{status:201,headers:{'Cache-Control':'private, no-store'}});
	}catch(error){
		await Promise.all(uploadedObjects.map(async object=>{
			try{
				const deleted=await deletePrivateObject('kyc',object.ownerId,object.key);
				if(!deleted)console.error('KYC evidence cleanup is pending.',{ownerId:object.ownerId});
			}catch(cleanupError){
				console.error('KYC evidence cleanup failed.',{ownerId:object.ownerId,errorType:cleanupError instanceof Error?cleanupError.name:'UnknownError'});
			}
		}));
		if(error instanceof Error&&error.message==='UNAUTHORIZED')return NextResponse.json({error:'Unauthorized'},{status:401});
		if(error instanceof PrivateFileEncryptionError)return NextResponse.json({error:error.message},{status:error.status});
		if(error instanceof Error&&error.message==='KYC_ENCRYPTION_KEY_REQUIRED')return NextResponse.json({error:'Identity verification is not configured for secure data storage. Contact support.'},{status:503});
		if(error instanceof Error&&error.message==='KYC_IDENTITY_DECRYPTION_FAILED')return NextResponse.json({error:'Stored identity details could not be decrypted. Contact support.'},{status:503});
		if(error instanceof KycInputError)return NextResponse.json({error:error.message},{status:error.status});
		if(error instanceof PrivateStorageError)return NextResponse.json({error:error.message},{status:error.status});
		if(error instanceof Error&&error.message==='RATE_LIMITED')return NextResponse.json({error:'Too many verification submissions. Try again later.'},{status:429});
		if(error instanceof Error&&error.message==='VERIFICATION_ALREADY_ACTIVE')return NextResponse.json({error:'A verification case is already awaiting review.'},{status:409});
		if(error instanceof Error&&error.message==='VERIFICATION_ALREADY_APPROVED')return NextResponse.json({error:'Your first-party identity verification is already approved.'},{status:409});
		if(error instanceof Error&&error.message==='TIER_2_ALREADY_APPROVED')return NextResponse.json({error:'Your Tier 2 identity review has already been approved.'},{status:409});
		if(error instanceof Error&&['TIER_REQUEST_CHANGED','TIER_REQUEST_ALREADY_ACTIVE'].includes(error.message))return NextResponse.json({error:'A Tier 2 request is already being reviewed. Refresh your tier status before submitting again.'},{status:409});
		if(error instanceof Error&&error.message==='VERIFICATION_STATE_CHANGED')return NextResponse.json({error:'The verification case changed while submitting. Try again.'},{status:409});
		const code=error&&typeof error==='object'&&'code' in error?String(error.code):'';
		if(code==='P2002'||code==='P2034')return NextResponse.json({error:'The verification case changed while submitting. Refresh its status and try again.'},{status:409});
		const schemaUnavailable=code==='P2021'||code==='P2022';
		console.error('KYC verification submission failed.',{errorType:error instanceof Error?error.name:'UnknownError',...(code?{errorCode:code}:{})});
		return NextResponse.json({error:schemaUnavailable?'Identity verification is unavailable because the application database schema needs an update. Contact support.':'Unable to submit identity verification.'},{status:503});
	}
}
