import {NextResponse} from 'next/server';
import {NotificationDeliveryStatus,PushDeliveryStatus} from '@prisma/client';
import {requireAdmin} from '@/lib/auth';
import {db} from '@/lib/db';
import {rateLimit} from '@/lib/rate-limit';

export const dynamic='force-dynamic';
const privateHeaders={'Cache-Control':'private, no-store'};

export async function GET(){
	try{
		const admin=await requireAdmin();
		rateLimit(`admin-notification-deliveries:${admin.id}`,30,60_000);
		const [channels,push,failedChannels,failedPush]=await Promise.all([
			db.notificationDelivery.groupBy({by:['channel','status'],_count:{_all:true}}),
			db.pushDelivery.groupBy({by:['status'],_count:{_all:true}}),
			db.notificationDelivery.findMany({
				where:{status:NotificationDeliveryStatus.FAILED},
				select:{id:true,channel:true,lastErrorCode:true,createdAt:true,notification:{select:{id:true,type:true,createdAt:true}}},
				orderBy:{updatedAt:'desc'},
				take:50,
			}),
			db.pushDelivery.findMany({
				where:{status:PushDeliveryStatus.FAILED},
				select:{id:true,lastErrorCode:true,createdAt:true,outbox:{select:{notification:{select:{id:true,type:true,createdAt:true}}}}},
				orderBy:{updatedAt:'desc'},
				take:50,
			}),
		]);
		const failures=[
			...failedChannels.map(item=>({
				id:item.id,channel:item.channel,status:'FAILED',errorCode:item.lastErrorCode,
				createdAt:item.createdAt,notificationId:item.notification.id,type:item.notification.type,
				notificationCreatedAt:item.notification.createdAt,
			})),
			...failedPush.map(item=>({
				id:item.id,channel:'WEB_PUSH',status:'FAILED',errorCode:item.lastErrorCode,
				createdAt:item.createdAt,notificationId:item.outbox.notification.id,type:item.outbox.notification.type,
				notificationCreatedAt:item.outbox.notification.createdAt,
			})),
		].sort((a,b)=>b.createdAt.getTime()-a.createdAt.getTime()).slice(0,50);
		return NextResponse.json({
			counts:[
				...channels.map(item=>({channel:item.channel,status:item.status,count:item._count._all})),
				...push.map(item=>({channel:'WEB_PUSH',status:item.status,count:item._count._all})),
			],
			failures,
		},{headers:privateHeaders});
	}catch(error){
		if(error instanceof Error&&error.message==='UNAUTHORIZED')return NextResponse.json({error:'Unauthorized'},{status:401,headers:privateHeaders});
		if(error instanceof Error&&error.message==='FORBIDDEN')return NextResponse.json({error:'Forbidden'},{status:403,headers:privateHeaders});
		if(error instanceof Error&&error.message==='RATE_LIMITED')return NextResponse.json({error:'Too many delivery review requests. Try again shortly.'},{status:429,headers:privateHeaders});
		console.error('Admin notification delivery review failed.',error instanceof Error?error.name:'UnknownError');
		return NextResponse.json({error:'Unable to load notification delivery results.'},{status:500,headers:privateHeaders});
	}
}
