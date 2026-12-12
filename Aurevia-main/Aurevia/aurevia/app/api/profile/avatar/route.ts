import {NextResponse} from 'next/server';
import {getServerSession} from 'next-auth';
import {NotificationType,UserStatus} from '@prisma/client';
import sharp from 'sharp';
import {authOptions} from '@/lib/auth-options';
import {assertCurrentTermsAccepted} from '@/lib/auth';
import {db} from '@/lib/db';
import {createNotification} from '@/lib/notifications';
import {fileEncryptionAlgorithm,fileEncryptionVersion} from '@/lib/file-encryption';
import {createPrivateObjectKey,createPrivateSignedUrl,deletePrivateObject,hasMatchingFileExtension,PrivateStorageError,uploadPrivateObject} from '@/lib/private-storage';

const maxBytes=2*1024*1024;
const maxPixels=16_000_000;
const maxDimension=8_000;
const encryptedAvatarMime='application/vnd.aurevia.encrypted-avatar';
const noStore={'Cache-Control':'private, no-store'};

function detectImageMime(bytes:Buffer):string|null{
	if(bytes.length>=8&&bytes.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10])))return 'image/png';
	if(bytes.length>=3&&bytes[0]===0xff&&bytes[1]===0xd8&&bytes[2]===0xff)return 'image/jpeg';
	if(bytes.length>=12&&bytes.subarray(0,4).toString()==='RIFF'&&bytes.subarray(8,12).toString()==='WEBP')return 'image/webp';
	return null;
}

class AvatarImageError extends Error{
	constructor(message:string,readonly status:number){super(message);this.name='AvatarImageError';}
}

async function normalizeAvatar(file:File){
	if(file.size===0)throw new AvatarImageError('Choose a non-empty profile photo.',400);
	if(file.size>maxBytes)throw new AvatarImageError('Profile photo must be 2 MB or smaller.',413);
	const bytes=Buffer.from(await file.arrayBuffer());
	const mime=detectImageMime(bytes);
	if(!mime||mime!==file.type||!hasMatchingFileExtension(file.name,mime)){
		throw new AvatarImageError('Choose a valid PNG, JPEG, or WebP profile photo.',415);
	}
	try{
		const image=sharp(bytes,{limitInputPixels:maxPixels,failOn:'warning'});
		const metadata=await image.metadata();
		if(metadata.format!==mime.slice('image/'.length)||!metadata.width||!metadata.height){
			throw new AvatarImageError('The profile photo could not be decoded.',400);
		}
		if(metadata.width>maxDimension||metadata.height>maxDimension||metadata.width*metadata.height>maxPixels){
			throw new AvatarImageError('Profile photo dimensions are too large.',413);
		}
		const normalized=await image.rotate().resize({width:1024,height:1024,fit:'inside',withoutEnlargement:true}).webp({quality:82}).toBuffer();
		if(normalized.length>maxBytes)throw new AvatarImageError('Processed profile photo is too large.',413);
		return normalized;
	}catch(error){
		if(error instanceof AvatarImageError)throw error;
		throw new AvatarImageError('The profile photo is corrupt or cannot be decoded.',400);
	}
}

async function requireAvatarOwner(){
	const session=await getServerSession(authOptions);
	if(!session?.user?.id)throw new Error('UNAUTHORIZED');
	if(session.user.role!=='USER'&&session.user.role!=='ADMIN')throw new Error('FORBIDDEN');
	await assertCurrentTermsAccepted(session.user.id);
	const user=await db.user.findUnique({where:{id:session.user.id},select:{id:true,role:true,status:true}});
	if(!user||user.status!==UserStatus.ACTIVE)throw new Error('FORBIDDEN');
	return {id:user.id,role:user.role};
}

function authError(error:unknown){
	if(error instanceof Error&&error.message==='UNAUTHORIZED')return NextResponse.json({error:'Unauthorized'},{status:401,headers:noStore});
	if(error instanceof Error&&error.message==='FORBIDDEN')return NextResponse.json({error:'Forbidden'},{status:403,headers:noStore});
	return null;
}

export async function GET(request:Request){
	try{
		const user=await requireAvatarOwner();
		const params=new URL(request.url).searchParams;
		const requestedUserId=params.get('userId');
		if(requestedUserId!==null&&user.role!=='ADMIN')return NextResponse.json({error:'Forbidden'},{status:403,headers:noStore});
		if(requestedUserId!==null&&(!requestedUserId.trim()||requestedUserId.length>128))return NextResponse.json({error:'Invalid user identifier.'},{status:400,headers:noStore});
		const targetId=requestedUserId||user.id;
		const profile=requestedUserId
			?await db.$transaction(async tx=>{
				const target=await tx.user.findUnique({where:{id:targetId,status:UserStatus.ACTIVE},select:{avatarKey:true,avatarEncryptionVersion:true}});
				if(!target)return null;
				await tx.auditLog.create({data:{actorId:user.id,action:'ADMIN_USER_AVATAR_VIEWED',entity:'USER_AVATAR',entityId:targetId,metadata:{hasAvatar:!!target.avatarKey,encryptionVersion:target.avatarEncryptionVersion}}});
				return target;
			})
			:await db.user.findUnique({where:{id:targetId,status:UserStatus.ACTIVE},select:{avatarKey:true,avatarEncryptionVersion:true}});
		if(requestedUserId&&!profile)return NextResponse.json({error:'User account not found.'},{status:404,headers:noStore});
		if(!profile?.avatarKey)return NextResponse.json({url:null},{headers:noStore});
		if(profile.avatarEncryptionVersion===null||profile.avatarEncryptionVersion===undefined){
			return NextResponse.json({url:await createPrivateSignedUrl('avatar',targetId,profile.avatarKey)},{headers:noStore});
		}
		if(profile.avatarEncryptionVersion!==fileEncryptionVersion){
			return NextResponse.json({error:'This encrypted profile photo version is not supported.'},{status:503,headers:noStore});
		}
		const recipientIdentity=await db.userEncryptionIdentity.findFirst({
			where:{userId:user.id,revokedAt:null,version:fileEncryptionVersion,algorithm:fileEncryptionAlgorithm},
			select:{id:true,version:true},
		});
		if(!recipientIdentity)return NextResponse.json({error:'Set up or recover file encryption on this device to view encrypted profile photos.'},{status:403,headers:noStore});
		const envelope=await db.privateFileKeyEnvelope.findFirst({
			where:{
				ownerId:targetId,area:'avatar',storageKey:profile.avatarKey,
				recipientIdentityId:recipientIdentity.id,revokedAt:null,
				recipientIdentity:{is:{userId:user.id,revokedAt:null}},
			},
			select:{wrappedFileKey:true},
		});
		if(!envelope)return NextResponse.json({error:'This account is not an authorized recipient for the encrypted photo.'},{status:403,headers:noStore});
		const signedUrl=await createPrivateSignedUrl('avatar',targetId,profile.avatarKey);
		const storageResponse=await fetch(signedUrl,{cache:'no-store',redirect:'error',signal:AbortSignal.timeout(8_000)});
		if(!storageResponse.ok)throw new PrivateStorageError('Encrypted profile photo is temporarily unavailable.',503);
		const ciphertext=await storageResponse.arrayBuffer();
		if(ciphertext.byteLength<28||ciphertext.byteLength>maxBytes+16)throw new PrivateStorageError('Encrypted profile photo data is invalid.',503);
		return new Response(ciphertext,{status:200,headers:{
			...noStore,
			'Content-Type':encryptedAvatarMime,
			'Content-Length':String(ciphertext.byteLength),
			'X-Aurevia-Avatar-Version':String(recipientIdentity.version),
			'X-Aurevia-Avatar-Key':envelope.wrappedFileKey,
			'X-Content-Type-Options':'nosniff',
		}});
	}catch(error){
		const auth=authError(error);
		if(auth)return auth;
		if(error instanceof PrivateStorageError)return NextResponse.json({error:error.message},{status:error.status,headers:noStore});
		console.error('[profile-avatar] Photo retrieval failed.',{errorName:error instanceof Error?error.name:'UnknownError'});
		return NextResponse.json({error:'Profile photo is temporarily unavailable.'},{status:503,headers:noStore});
	}
}

export async function POST(request:Request){
	let newKey:string|undefined;
	let ownerId:string|undefined;
	let committed=false;
	try{
		const user=await requireAvatarOwner();
		ownerId=user.id;
		const contentLength=Number(request.headers.get('content-length')||0);
		if(contentLength>maxBytes+64*1024)return NextResponse.json({error:'Profile photo must be 2 MB or smaller.'},{status:413,headers:noStore});
		const form=await request.formData();
		const file=form.get('file');
		if(!(file instanceof File)){
			return NextResponse.json({error:'Choose a profile photo no larger than 2 MB.'},{status:400,headers:noStore});
		}
		const bytes=await normalizeAvatar(file);
		const avatarKey=createPrivateObjectKey('avatar',user.id,'image/webp');
		newKey=avatarKey;
		const previous=await db.user.findUnique({
			where:{id:user.id},
			select:{avatarKey:true,avatarEncryptionVersion:true},
		});
		await uploadPrivateObject('avatar',user.id,avatarKey,bytes,'image/webp');
		await db.$transaction(async tx=>{
			await tx.user.findUniqueOrThrow({where:{id:user.id},select:{id:true}});
			const saved=await tx.user.updateMany({
				where:{
					id:user.id,
					avatarKey:previous?.avatarKey??null,
					avatarEncryptionVersion:previous?.avatarEncryptionVersion??null,
				},
				data:{avatarKey,avatarEncryptionVersion:null},
			});
			if(saved.count!==1)throw new Error('AVATAR_CHANGED');
			await tx.auditLog.create({
				data:{
					actorId:user.id,action:'PROFILE_AVATAR_UPDATED',entity:'USER',entityId:user.id,
					metadata:{contentType:'image/webp',size:bytes.length,encryptionVersion:null,storage:'private-server-managed'},
				},
			});
			if(user.role==='USER')await createNotification(tx,{
				userId:user.id,type:NotificationType.SECURITY,title:'Profile photo updated',
				message:'Your profile photo was updated.',dedupeKey:`security:${user.id}:avatar:${avatarKey.split('/').at(-1)}`,actionUrl:'/settings',
			});
		});
		committed=true;
		if(previous?.avatarKey){
			try{
				await db.privateFileKeyEnvelope.deleteMany({where:{area:'avatar',storageKey:previous.avatarKey}});
				await deletePrivateObject('avatar',user.id,previous.avatarKey);
			}catch(error){
				console.error('[profile-avatar] Previous photo cleanup failed.',{errorName:error instanceof Error?error.name:'UnknownError'});
			}
		}
		return NextResponse.json({ok:true,encryptionVersion:null},{status:201,headers:noStore});
	}catch(error){
		if(!committed&&newKey&&ownerId){
			try{await deletePrivateObject('avatar',ownerId,newKey)}
			catch(cleanupError){
				console.error('[profile-avatar] Failed upload cleanup failed.',{errorName:cleanupError instanceof Error?cleanupError.name:'UnknownError'});
			}
		}
		const auth=authError(error);
		if(auth)return auth;
		if(error instanceof AvatarImageError)return NextResponse.json({error:error.message},{status:error.status,headers:noStore});
		if(error instanceof Error&&error.message==='AVATAR_CHANGED'){
			return NextResponse.json({error:'The profile photo changed. Please retry.'},{status:409,headers:noStore});
		}
		if(error instanceof PrivateStorageError)return NextResponse.json({error:error.message},{status:error.status,headers:noStore});
		console.error('[profile-avatar] Upload failed.',{errorName:error instanceof Error?error.name:'UnknownError'});
		return NextResponse.json({error:'Profile photo upload is temporarily unavailable.'},{status:503,headers:noStore});
	}
}
