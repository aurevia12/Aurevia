import {beforeAll,beforeEach,describe,expect,it,vi} from 'vitest';
import {webcrypto} from 'node:crypto';

const mocks=vi.hoisted(()=>({
	getServerSession:vi.fn(),
	assertCurrentTermsAccepted:vi.fn(),
	findUser:vi.fn(),
	findIdentity:vi.fn(),
	createIdentity:vi.fn(),
	findRecipients:vi.fn(),
	createAudit:vi.fn(),
	transaction:vi.fn(),
}));

vi.mock('next-auth',()=>({getServerSession:mocks.getServerSession}));
vi.mock('@/lib/auth-options',()=>({authOptions:{}}));
vi.mock('@/lib/auth',()=>({
	assertCurrentTermsAccepted:mocks.assertCurrentTermsAccepted,
	authFailureStatus:(error:unknown)=>error instanceof Error&&error.message==='UNAUTHORIZED'?401:error instanceof Error&&error.message==='FORBIDDEN'?403:null,
}));
vi.mock('@/lib/db',()=>({db:{
	user:{findUnique:mocks.findUser},
	userEncryptionIdentity:{findFirst:mocks.findIdentity,create:mocks.createIdentity,findMany:mocks.findRecipients},
	auditLog:{create:mocks.createAudit},
	$transaction:mocks.transaction,
}}));

import {GET as getIdentity,POST as registerIdentity} from '../app/api/encryption/identity/route';
import {GET as getRecipients} from '../app/api/encryption/admin-recipients/route';

let encodedPublicKey='';
function encode(bytes:Uint8Array){
	let binary='';
	for(const byte of bytes)binary+=String.fromCharCode(byte);
	return btoa(binary).replace(/\+/g,'-').replace(/\//g,'_').replace(/=+$/,'');
}

function validIdentity(){
	return {
		version:1,
		algorithm:'RSA-OAEP-3072-SHA256',
		publicKey:encodedPublicKey,
		recoveryCiphertext:encode(new Uint8Array(900).fill(3)),
		recoverySalt:encode(new Uint8Array(16).fill(4)),
		recoveryIv:encode(new Uint8Array(12).fill(5)),
		recoveryIterations:600_000,
		recoveryVersion:1,
	};
}

beforeAll(async()=>{
	const keyPair=await webcrypto.subtle.generateKey(
		{name:'RSA-OAEP',modulusLength:3072,publicExponent:new Uint8Array([1,0,1]),hash:'SHA-256'},
		true,['encrypt','decrypt'],
	);
	encodedPublicKey=encode(new Uint8Array(await webcrypto.subtle.exportKey('spki',keyPair.publicKey)));
});

beforeEach(()=>{
	vi.clearAllMocks();
	mocks.getServerSession.mockResolvedValue({user:{id:'user-1',role:'USER'}});
	mocks.assertCurrentTermsAccepted.mockResolvedValue(undefined);
	mocks.findUser.mockResolvedValue({id:'user-1',status:'ACTIVE',role:'USER'});
	mocks.findIdentity.mockResolvedValue(null);
	mocks.createIdentity.mockResolvedValue({id:'identity-1',version:1,algorithm:'RSA-OAEP-3072-SHA256',publicKey:encodedPublicKey});
	mocks.findRecipients.mockResolvedValue([{id:'admin-identity',userId:'admin-1',version:1,publicKey:encodedPublicKey}]);
	mocks.createAudit.mockResolvedValue({});
	mocks.transaction.mockImplementation(async(callback)=>callback({
		userEncryptionIdentity:{create:mocks.createIdentity},
		auditLog:{create:mocks.createAudit},
	}));
});

describe('encryption identity APIs',()=>{
	it('registers only public and recovery-encrypted key material',async()=>{
		const identity=validIdentity();
		const response=await registerIdentity(new Request('https://aurevia.test/api/encryption/identity',{
			method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(identity),
		}));

		expect(response.status).toBe(201);
		expect(mocks.createIdentity).toHaveBeenCalledWith({
			data:{userId:'user-1',...identity},
			select:{id:true,version:true,algorithm:true,publicKey:true},
		});
		const stored=JSON.stringify(mocks.createIdentity.mock.calls[0][0]);
		expect(stored).not.toContain('privateKey');
		expect(stored).not.toContain('recoveryCode');
	});

	it('does not replace an existing active identity',async()=>{
		mocks.findIdentity.mockResolvedValue({
			id:'existing-identity',publicKey:'different',recoveryCiphertext:'different',recoverySalt:'different',recoveryIv:'different',
		});
		const response=await registerIdentity(new Request('https://aurevia.test/api/encryption/identity',{
			method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(validIdentity()),
		}));

		expect(response.status).toBe(409);
		expect(mocks.createIdentity).not.toHaveBeenCalled();
	});

	it('makes identity registration safe to retry after a lost response',async()=>{
		const identity=validIdentity();
		mocks.findIdentity.mockResolvedValue({id:'existing-identity',...identity});
		const response=await registerIdentity(new Request('https://aurevia.test/api/encryption/identity',{
			method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(identity),
		}));

		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({
			identity:{id:'existing-identity',version:1,algorithm:'RSA-OAEP-3072-SHA256',publicKey:encodedPublicKey},
		});
		expect(mocks.createIdentity).not.toHaveBeenCalled();
	});

	it('returns only public keys for active enrolled administrators',async()=>{
		const response=await getRecipients();

		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({recipients:[{identityId:'admin-identity',userId:'admin-1',version:1,publicKey:encodedPublicKey}]});
		expect(mocks.findRecipients).toHaveBeenCalledWith(expect.objectContaining({
			where:{revokedAt:null,version:1,algorithm:'RSA-OAEP-3072-SHA256',userId:{not:'user-1'},user:{role:'ADMIN',status:'ACTIVE'}},
			select:{id:true,userId:true,version:true,publicKey:true},
		}));
	});

	it('requires an authenticated active account to read its identity',async()=>{
		mocks.getServerSession.mockResolvedValue(null);
		const response=await getIdentity();

		expect(response.status).toBe(401);
		expect(mocks.findIdentity).not.toHaveBeenCalled();
	});
});
