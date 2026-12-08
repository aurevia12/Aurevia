import {Eye} from 'lucide-react';

type Props={count:number|null|undefined;className:string};

export default function ClientStoryViewCount({count,className}:Props){
	return <p className={className}><Eye size={12} aria-hidden="true"/><span>{count==null?'Tracked view count unavailable':`${count.toLocaleString()} tracked ${count===1?'view':'views'}`}</span></p>;
}
