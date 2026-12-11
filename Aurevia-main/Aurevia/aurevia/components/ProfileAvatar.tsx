'use client';

import Image from 'next/image';
import {useEffect,useState} from 'react';
import {useSession} from 'next-auth/react';
import {UserRound} from 'lucide-react';
import {profileAvatarRequestUrl,profileAvatarUpdatedEvent,resolveProfileAvatarResponse} from '@/lib/profile-avatar-client';

export {notifyProfileAvatarUpdated} from '@/lib/profile-avatar-client';

export default function ProfileAvatar({className='',size=40,alt='',previewUrl}:{className?:string;size?:number;alt?:string;previewUrl?:string|null}){
	const [url,setUrl]=useState('');
	const {data:session,status}=useSession();
	const displayUrl=previewUrl||url;

	useEffect(()=>{
		if(status!=='authenticated'){setUrl('');return}
		const userId=session?.user?.id;
		if(!userId){setUrl('');return}
		let active=true;
		const controller=new AbortController();
		let objectUrl='';
		const load=async()=>{
			try{
				const response=await fetch(profileAvatarRequestUrl(userId,true),{cache:'no-store',signal:controller.signal});
				if(response.status===401||response.status===403||response.status===404){if(active){if(objectUrl)URL.revokeObjectURL(objectUrl);objectUrl='';setUrl('')}return}
				const result=await resolveProfileAvatarResponse(response,userId);
				if(active){
					if(objectUrl&&objectUrl!==result.url)URL.revokeObjectURL(objectUrl);
					objectUrl=result.objectUrl?result.url:'';
					setUrl(result.url);
				}else if(result.objectUrl)URL.revokeObjectURL(result.url);
			}catch(error){
				// A missing or temporarily unavailable private photo has a
				// first-class fallback; it is not an application exception.
				if(active&&!controller.signal.aborted){if(objectUrl)URL.revokeObjectURL(objectUrl);objectUrl='';setUrl('')}
			}
		};
		const onAvatarUpdated=(event:Event)=>{
			const detail=(event as CustomEvent<{userId?:unknown}>).detail;
			if(detail?.userId===userId)void load();
		};
		void load();
		const refreshTimer=window.setInterval(()=>void load(),90_000);
		window.addEventListener('focus',load);
		window.addEventListener(profileAvatarUpdatedEvent,onAvatarUpdated);
		return()=>{active=false;controller.abort();window.clearInterval(refreshTimer);window.removeEventListener('focus',load);window.removeEventListener(profileAvatarUpdatedEvent,onAvatarUpdated);if(objectUrl)URL.revokeObjectURL(objectUrl)};
	},[status,session?.user?.id]);

	return <span className={className} style={{display:'grid',placeItems:'center',boxSizing:'border-box',width:size,height:size,aspectRatio:'1 / 1',flexShrink:0,overflow:'hidden',borderRadius:'50%',clipPath:'circle(50%)'}} role={alt?'img':undefined} aria-label={alt||undefined} aria-hidden={alt?undefined:true}>
		{displayUrl?<Image src={displayUrl} alt="" width={size} height={size} unoptimized className="profile-avatar-image" style={{width:'100%',height:'100%',borderRadius:'50%',objectFit:'cover',objectPosition:'center',clipPath:'circle(50%)'}} onError={()=>{if(!previewUrl)setUrl('')}}/>:<UserRound size={Math.round(size*.54)} strokeWidth={1.7} className="profile-avatar-fallback-icon" aria-hidden="true"/>}
	</span>;
}
