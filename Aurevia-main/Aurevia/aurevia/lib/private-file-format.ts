const extensionsByMime:Record<string,readonly string[]>={
	'application/pdf':['pdf'],
	'image/jpeg':['jpg','jpeg'],
	'image/png':['png'],
	'image/webp':['webp'],
};

export function hasPrivateFileExtension(fileName:string,contentType:string){
	const extension=/\.([A-Za-z0-9]+)$/.exec(fileName.trim())?.[1]?.toLowerCase();
	return !!extension&&extensionsByMime[contentType]?.includes(extension)===true;
}

export function matchesPrivateFileSignature(bytes:Uint8Array,contentType:string){
	if(contentType==='application/pdf')return bytes.length>=5&&new TextDecoder().decode(bytes.subarray(0,5))==='%PDF-';
	if(contentType==='image/png')return bytes.length>=8&&bytes.subarray(0,8).every((byte,index)=>byte===[137,80,78,71,13,10,26,10][index]);
	if(contentType==='image/jpeg')return bytes.length>=3&&bytes[0]===0xff&&bytes[1]===0xd8&&bytes[2]===0xff;
	if(contentType==='image/webp')return bytes.length>=12&&new TextDecoder().decode(bytes.subarray(0,4))==='RIFF'&&new TextDecoder().decode(bytes.subarray(8,12))==='WEBP';
	return false;
}
