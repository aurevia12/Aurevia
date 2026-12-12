import {hasPrivateFileExtension,matchesPrivateFileSignature} from './private-file-format';

export type DirectPrivateFileArea='kyc'|'receipt'|'support'|'tax';

const allowedTypes:Record<DirectPrivateFileArea,readonly string[]>={
	kyc:['application/pdf','image/jpeg','image/png','image/webp'],
	receipt:['application/pdf','image/jpeg','image/png','image/webp'],
	support:['application/pdf','image/jpeg','image/png','image/webp'],
	tax:['application/pdf','image/jpeg','image/png','image/webp'],
};

export class PrivateFileUploadError extends Error {
	constructor(message:string,readonly status=415){
		super(message);
		this.name='PrivateFileUploadError';
	}
}

export function validatePrivateFileUpload(file:File,bytes:Buffer,area:DirectPrivateFileArea,maxBytes:number){
	if(!file.size||file.size!==bytes.length)throw new PrivateFileUploadError('Choose a non-empty file.');
	if(file.size>maxBytes)throw new PrivateFileUploadError(`Choose a file no larger than ${Math.floor(maxBytes/(1024*1024))} MB.`,413);
	if(!allowedTypes[area].includes(file.type)||!matchesPrivateFileSignature(bytes,file.type)||!hasPrivateFileExtension(file.name,file.type)){
		throw new PrivateFileUploadError('Choose a valid PDF, JPEG, PNG, or WebP file with a matching file extension.');
	}
	return {contentType:file.type,size:bytes.length};
}
