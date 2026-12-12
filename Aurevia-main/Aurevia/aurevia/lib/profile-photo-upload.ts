'use client';

const maximumPhotoBytes=2*1024*1024;
const allowedPhotoTypes=new Set(['image/jpeg','image/png','image/webp']);

export async function uploadProfilePhoto(file:File){
	if(!file.size||file.size>maximumPhotoBytes)throw new Error('Choose an image no larger than 2 MB.');
	if(!allowedPhotoTypes.has(file.type))throw new Error('Profile photos must be PNG, JPEG, or WebP images.');
	const form=new FormData();
	form.set('file',file);
	const response=await fetch('/api/profile/avatar',{method:'POST',body:form});
	const result=await response.json();
	if(!response.ok)throw new Error(result.error||'Profile photo upload failed.');
	return result;
}
