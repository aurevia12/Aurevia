'use client';

import {
	decryptPrivateFile,
	encryptedFileOverheadBytes,
	fileEncryptionVersion,
	type EncryptedPrivateFileArea,
} from '@/lib/file-encryption';
import {getEncryptionPrivateKey} from '@/lib/browser-encryption-key-store';
import {hasPrivateFileExtension,matchesPrivateFileSignature} from '@/lib/private-file-format';

export const encryptedPrivateFileMime='application/vnd.aurevia.encrypted-file';
export const maxPrivateEvidenceBytes=5*1024*1024;

async function responseJson(response:Response){
	try{return await response.json() as {error?:string}}
	catch{return {}}
}

export async function validatePrivateFileForUpload(file:File,maxBytes:number,allowedMimeTypes:readonly string[]){
	if(!file.size||file.size>maxBytes)throw new Error(`Choose a file no larger than ${Math.floor(maxBytes/(1024*1024))} MB.`);
	if(!allowedMimeTypes.includes(file.type))throw new Error('This private file type is not supported.');
	const signature=new Uint8Array(await file.slice(0,16).arrayBuffer());
	if(!matchesPrivateFileSignature(signature,file.type)||!hasPrivateFileExtension(file.name,file.type)){
		throw new Error('The file contents do not match its supported file type.');
	}
}

export async function validateKycImageFile(file:File,side:'FRONT'|'BACK'|'SELFIE',maxBytes:number){
	if(!['image/jpeg','image/png','image/webp'].includes(file.type)||!matchesPrivateFileSignature(new Uint8Array(await file.slice(0,16).arrayBuffer()),file.type)){
		throw new Error('Choose a valid JPEG, PNG, or WebP identity image.');
	}
	if(!file.size||file.size>maxBytes)throw new Error(`Each identity image must be ${Math.floor(maxBytes/(1024*1024))} MB or smaller.`);
	let bitmap:ImageBitmap;
	try{bitmap=await createImageBitmap(file)}
	catch{throw new Error('The identity image is corrupt or cannot be decoded.')}
	try{
		const minimum=side==='SELFIE'?250:400;
		if(bitmap.width>8_000||bitmap.height>8_000||bitmap.width*bitmap.height>40_000_000){
			throw new Error('Identity image dimensions are too large.');
		}
		if(bitmap.width<minimum||bitmap.height<minimum){
			throw new Error('The image resolution is too low. Retake or upload a larger image.');
		}
	}finally{bitmap.close()}
}

export async function resolvePrivateFileResponse(
	response:Response,
	ownerId:string,
	readerId:string,
	area:EncryptedPrivateFileArea,
){
	if(!response.ok){
		const result=await responseJson(response);
		throw new Error(result.error||'Private document is unavailable.');
	}
	if(response.headers.get('content-type')?.split(';')[0]!==encryptedPrivateFileMime){
		const result=await response.json() as {url?:unknown};
		if(typeof result.url!=='string')throw new Error('Private document response is invalid.');
		return {url:result.url,objectUrl:false};
	}
	const version=Number(response.headers.get('x-aurevia-file-version'));
	const contentType=response.headers.get('x-aurevia-file-content-type');
	const wrappedKey=response.headers.get('x-aurevia-file-key');
	const expectedSize=Number(response.headers.get('x-aurevia-file-size'));
	if(version!==fileEncryptionVersion||!contentType||!wrappedKey||!Number.isSafeInteger(expectedSize)||expectedSize<1){
		throw new Error('Encrypted private-file metadata is invalid.');
	}
	const privateKey=await getEncryptionPrivateKey(readerId,version);
	if(!privateKey)throw new Error('Recover file encryption in Settings to view this private document.');
	const encryptedBytes=new Uint8Array(await response.arrayBuffer());
	if(encryptedBytes.byteLength!==expectedSize+encryptedFileOverheadBytes)throw new Error('Encrypted private-file data is incomplete.');
	const plaintext=await decryptPrivateFile(encryptedBytes,ownerId,area,wrappedKey,privateKey);
	if(plaintext.byteLength!==expectedSize)throw new Error('Decrypted private-file size does not match its metadata.');
	return {url:URL.createObjectURL(new Blob([plaintext],{type:contentType})),objectUrl:true};
}

export async function openPrivateFile(
	url:string,
	ownerId:string,
	readerId:string,
	area:EncryptedPrivateFileArea,
){
	const popup=window.open('about:blank','_blank');
	if(!popup)throw new Error('Allow pop-ups to open the private document.');
	popup.opener=null;
	try{
		const response=await fetch(url,{cache:'no-store'});
		const file=await resolvePrivateFileResponse(response,ownerId,readerId,area);
		popup.location.replace(file.url);
		if(file.objectUrl)window.setTimeout(()=>URL.revokeObjectURL(file.url),300_000);
	} catch(error){
		popup.close();
		throw error;
	}
}
