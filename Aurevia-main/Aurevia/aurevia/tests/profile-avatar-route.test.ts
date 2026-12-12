import {beforeEach,describe,expect,it,vi} from 'vitest';
import sharp from 'sharp';

const mocks=vi.hoisted(()=>({
	getServerSession:vi.fn(),
	assertCurrentTermsAccepted:vi.fn(),
	createPrivateSignedUrl:vi.fn(),
	findUnique:vi.fn(),
	findUniqueOrThrow:vi.fn(),
	updateMany:vi.fn(),
	auditCreate:vi.fn(),
	transaction:vi.fn(),
	createNotification:vi.fn(),
	createPrivateObjectKey:vi.fn(),
	uploadPrivateObject:vi.fn(),
	deletePrivateObject:vi.fn(),
	identityFindFirst:vi.fn(),
	envelopeFindFirst:vi.fn(),
	envelopeDeleteMany:vi.fn(),
}));

vi.mock('next-auth',()=>({getServerSession:mocks.getServerSession}));
vi.mock('@/lib/auth-options',()=>({authOptions:{}}));
vi.mock('@/lib/auth',()=>({assertCurrentTermsAccepted:mocks.assertCurrentTermsAccepted}));
vi.mock('@/lib/db',()=>({db:{
	user:{findUnique:mocks.findUnique},
	userEncryptionIdentity:{findFirst:mocks.identityFindFirst},
	privateFileKeyEnvelope:{findFirst:mocks.envelopeFindFirst,deleteMany:mocks.envelopeDeleteMany},
	$transaction:mocks.transaction,
}}));
vi.mock('@/lib/notifications',()=>({createNotification:mocks.createNotification}));
vi.mock('@/lib/private-storage',()=>({
	createPrivateObjectKey:mocks.createPrivateObjectKey,
	createPrivateSignedUrl:mocks.createPrivateSignedUrl,
	deletePrivateObject:mocks.deletePrivateObject,
	hasMatchingFileExtension:vi.fn(()=>true),
	PrivateStorageError:class PrivateStorageError extends Error {status=503},
	uploadPrivateObject:mocks.uploadPrivateObject,
}));

import {GET,POST} from '../app/api/profile/avatar/route';

async function photoFile(){
	const bytes=await sharp({create:{width:1,height:1,channels:3,background:{r:30,g:80,b:140}}}).png().toBuffer();
	return new File([bytes],'avatar.png',{type:'image/png'});
}

function photoForm(file:File){
	const form=new FormData();
	form.set('file',file);
	return form;
}

describe('profile avatar routes',()=>{
	beforeEach(()=>{
		vi.clearAllMocks();
		mocks.getServerSession.mockResolvedValue({user:{id:'verified-user',role:'USER'}});
		mocks.assertCurrentTermsAccepted.mockResolvedValue(undefined);
		mocks.findUnique.mockImplementation(async(args:{select?:Record<string,unknown>})=>{
			if(args.select?.role)return {id:'verified-user',role:'USER',status:'ACTIVE'};
			return {avatarKey:null,avatarEncryptionVersion:null};
		});
		mocks.findUniqueOrThrow.mockResolvedValue({id:'verified-user'});
		mocks.updateMany.mockResolvedValue({count:1});
		mocks.auditCreate.mockResolvedValue({});
		mocks.envelopeDeleteMany.mockResolvedValue({count:0});
		mocks.transaction.mockImplementation(async(callback)=>callback({
			user:{findUnique:mocks.findUnique,findUniqueOrThrow:mocks.findUniqueOrThrow,updateMany:mocks.updateMany},
			auditLog:{create:mocks.auditCreate},
		}));
		mocks.createPrivateObjectKey.mockReturnValue('verified-user/avatar-key.webp');
		mocks.createPrivateSignedUrl.mockResolvedValue('https://storage.example/avatar-preview');
		mocks.uploadPrivateObject.mockResolvedValue(undefined);
		mocks.deletePrivateObject.mockResolvedValue(undefined);
		mocks.identityFindFirst.mockImplementation(async(args:{where?:{id?:string}})=>args.where?.id?{id:'owner-identity'}:{id:'reader-identity',version:1});
		mocks.envelopeFindFirst.mockResolvedValue({wrappedFileKey:'C'.repeat(512)});
	});

	it.each(['USER','ADMIN'] as const)('uploads a valid private photo for %s without encryption enrollment',async role=>{
		mocks.getServerSession.mockResolvedValue({user:{id:'verified-user',role}});
		mocks.findUnique.mockImplementation(async(args:{select?:Record<string,unknown>})=>{
			if(args.select?.role)return {id:'verified-user',role,status:'ACTIVE'};
			return {avatarKey:null,avatarEncryptionVersion:null};
		});
		const response=await POST(new Request('https://aurevia.test/api/profile/avatar',{method:'POST',body:photoForm(await photoFile())}));

		expect(response.status).toBe(201);
		expect(await response.json()).toEqual({ok:true,encryptionVersion:null});
		expect(mocks.uploadPrivateObject).toHaveBeenCalledWith(
			'avatar','verified-user','verified-user/avatar-key.webp',expect.any(Buffer),'image/webp',
		);
		expect(mocks.updateMany).toHaveBeenCalledWith({
			where:{id:'verified-user',avatarKey:null,avatarEncryptionVersion:null},
			data:{avatarKey:'verified-user/avatar-key.webp',avatarEncryptionVersion:null},
		});
		expect(mocks.identityFindFirst).not.toHaveBeenCalled();
		expect(mocks.envelopeDeleteMany).not.toHaveBeenCalled();
	});

	it('rejects files whose declared MIME type does not match their image signature',async()=>{
		const file=new File([new Uint8Array(64)],'avatar.png',{type:'image/png'});
		const response=await POST(new Request('https://aurevia.test/api/profile/avatar',{method:'POST',body:photoForm(file)}));

		expect(response.status).toBe(415);
		expect(mocks.uploadPrivateObject).not.toHaveBeenCalled();
	});

	it('rejects image-signature files that Sharp cannot decode',async()=>{
		const file=new File([new Uint8Array([137,80,78,71,13,10,26,10,...new Array(32).fill(0)])],'avatar.png',{type:'image/png'});
		const response=await POST(new Request('https://aurevia.test/api/profile/avatar',{method:'POST',body:photoForm(file)}));

		expect(response.status).toBe(400);
		expect(mocks.uploadPrivateObject).not.toHaveBeenCalled();
	});

	it('keeps legacy avatars on the existing authorized signed-URL path',async()=>{
		mocks.findUnique.mockImplementation(async(args:{select?:Record<string,unknown>})=>{
			if(args.select?.role)return {id:'verified-user',role:'USER',status:'ACTIVE'};
			return {avatarKey:'verified-user/legacy.webp',avatarEncryptionVersion:null};
		});
		mocks.createPrivateSignedUrl.mockResolvedValue('https://storage.example/legacy-photo');
		const response=await GET(new Request('https://aurevia.test/api/profile/avatar'));

		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({url:'https://storage.example/legacy-photo'});
		expect(mocks.identityFindFirst).not.toHaveBeenCalled();
	});

	it('requires a current recipient envelope before serving encrypted data',async()=>{
		mocks.findUnique.mockImplementation(async(args:{select?:Record<string,unknown>})=>{
			if(args.select?.role)return {id:'verified-user',role:'USER',status:'ACTIVE'};
			return {avatarKey:'verified-user/encrypted.webp',avatarEncryptionVersion:1};
		});
		mocks.envelopeFindFirst.mockResolvedValue(null);
		const response=await GET(new Request('https://aurevia.test/api/profile/avatar'));

		expect(response.status).toBe(403);
		expect(mocks.createPrivateSignedUrl).not.toHaveBeenCalled();
	});

	it('serves encrypted avatar bytes only to an active envelope recipient',async()=>{
		mocks.getServerSession.mockResolvedValue({user:{id:'admin-1',role:'ADMIN'}});
		mocks.findUnique.mockImplementation(async(args:{where?:{id?:string};select?:Record<string,unknown>})=>{
			if(args.select?.role)return {id:'admin-1',role:'ADMIN',status:'ACTIVE'};
			return {avatarKey:'target-user/encrypted.webp',avatarEncryptionVersion:1};
		});
		mocks.createPrivateSignedUrl.mockResolvedValue('https://storage.example/encrypted-photo');
		const fetchMock=vi.fn().mockResolvedValue(new Response(new Uint8Array(32)));
		vi.stubGlobal('fetch',fetchMock);
		try{
			const response=await GET(new Request('https://aurevia.test/api/profile/avatar?userId=target-user'));

			expect(response.status).toBe(200);
			expect(response.headers.get('content-type')).toBe('application/vnd.aurevia.encrypted-avatar');
			expect(response.headers.get('x-aurevia-avatar-key')).toBe('C'.repeat(512));
			expect(new Uint8Array(await response.arrayBuffer())).toHaveLength(32);
			expect(fetchMock).toHaveBeenCalledWith('https://storage.example/encrypted-photo',expect.objectContaining({cache:'no-store',redirect:'error'}));
		}finally{vi.unstubAllGlobals()}
	});

	it('blocks an administrator whose encryption identity is missing or revoked',async()=>{
		mocks.getServerSession.mockResolvedValue({user:{id:'admin-1',role:'ADMIN'}});
		mocks.findUnique.mockImplementation(async(args:{select?:Record<string,unknown>})=>{
			if(args.select?.role)return {id:'admin-1',role:'ADMIN',status:'ACTIVE'};
			return {avatarKey:'target-user/encrypted.webp',avatarEncryptionVersion:1};
		});
		mocks.identityFindFirst.mockResolvedValue(null);
		const response=await GET(new Request('https://aurevia.test/api/profile/avatar?userId=target-user'));

		expect(response.status).toBe(403);
		expect(mocks.envelopeFindFirst).not.toHaveBeenCalled();
		expect(mocks.createPrivateSignedUrl).not.toHaveBeenCalled();
	});

	it('does not allow a regular user to request another account avatar',async()=>{
		const response=await GET(new Request('https://aurevia.test/api/profile/avatar?userId=other-user'));

		expect(response.status).toBe(403);
		expect(mocks.findUnique).toHaveBeenCalledTimes(1);
		expect(mocks.auditCreate).not.toHaveBeenCalled();
	});
});
