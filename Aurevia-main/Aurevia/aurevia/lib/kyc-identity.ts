import {createCipheriv,createDecipheriv,randomBytes} from 'node:crypto';
import type {KycIdentityInformation} from '@/lib/kyc-identity-validation';

export {parseKycIdentityInformation} from '@/lib/kyc-identity-validation';
export type {KycIdentityInformation} from '@/lib/kyc-identity-validation';

export type EncryptedKycIdentityInformation={
	identityDataCiphertext:string;
	identityDataIv:string;
	identityDataAuthTag:string;
};

function encryptionKey(){
	const encoded=process.env.KYC_ENCRYPTION_KEY?.trim()||'';
	const key=Buffer.from(encoded,'base64');
	if(key.length!==32||key.toString('base64')!==encoded)throw new Error('KYC_ENCRYPTION_KEY_REQUIRED');
	return key;
}

export function encryptKycIdentityInformation(value:KycIdentityInformation):EncryptedKycIdentityInformation{
	const iv=randomBytes(12);
	const cipher=createCipheriv('aes-256-gcm',encryptionKey(),iv);
	const ciphertext=Buffer.concat([cipher.update(JSON.stringify(value),'utf8'),cipher.final()]);
	return {
		identityDataCiphertext:ciphertext.toString('base64'),
		identityDataIv:iv.toString('base64'),
		identityDataAuthTag:cipher.getAuthTag().toString('base64'),
	};
}

export function decryptKycIdentityInformation(record:EncryptedKycIdentityInformation):KycIdentityInformation{
	try{
		const decipher=createDecipheriv('aes-256-gcm',encryptionKey(),Buffer.from(record.identityDataIv,'base64'));
		decipher.setAuthTag(Buffer.from(record.identityDataAuthTag,'base64'));
		const plaintext=Buffer.concat([
			decipher.update(Buffer.from(record.identityDataCiphertext,'base64')),
			decipher.final(),
		]).toString('utf8');
		const parsed:unknown=JSON.parse(plaintext);
		if(!parsed||typeof parsed!=='object'||Array.isArray(parsed))throw new Error('KYC_IDENTITY_PAYLOAD_INVALID');
		const information=parsed as Partial<KycIdentityInformation>;
		if(typeof information.legalName!=='string'||typeof information.dateOfBirth!=='string'
			||!(information.documentExpiryDate===null||typeof information.documentExpiryDate==='string')){
			throw new Error('KYC_IDENTITY_PAYLOAD_INVALID');
		}
		return {
			legalName:information.legalName,
			dateOfBirth:information.dateOfBirth,
			documentExpiryDate:information.documentExpiryDate,
		};
	}catch(error){
		if(error instanceof Error&&error.message==='KYC_ENCRYPTION_KEY_REQUIRED')throw error;
		throw new Error('KYC_IDENTITY_DECRYPTION_FAILED');
	}
}
