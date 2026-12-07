import {randomUUID} from 'node:crypto';
import {ManagedNotice,ManagedNoticeStatus,ManagedNoticeType,NotificationType,NoticeVisibility,Prisma} from '@prisma/client';
import {enqueueNotificationDeliveries} from '@/lib/notifications';

type NoticeStore=Prisma.TransactionClient;
const userVisibleNoticeTypes:NoticeVisibility[]=[NoticeVisibility.USERS,NoticeVisibility.SYSTEM_CRITICAL];

export async function deliverNoticeToActiveUsers(tx:NoticeStore,notice:ManagedNotice){
	if(notice.type!==ManagedNoticeType.ANNOUNCEMENT
		||!userVisibleNoticeTypes.includes(notice.visibility)
		||notice.status!==ManagedNoticeStatus.PUBLISHED
		||!notice.enabled
		||!notice.publishedAt)return;
	const users=await tx.user.findMany({where:{role:'USER',status:'ACTIVE'},select:{id:true}});
	if(!users.length)return;
	const notifications=users.map(user=>({
		id:randomUUID(),
		userId:user.id,
		type:NotificationType.ANNOUNCEMENT,
		title:notice.title,
		message:notice.content,
		relatedEntity:notice.visibility===NoticeVisibility.SYSTEM_CRITICAL?'MANAGED_NOTICE_CRITICAL':'MANAGED_NOTICE',
		relatedId:`${notice.id}:${notice.publishedAt!.toISOString()}`,
		dedupeKey:`managed-notice:${notice.id}:${notice.publishedAt!.toISOString()}:${user.id}`,
	}));
	await tx.notification.createMany({data:notifications,skipDuplicates:true});
	const stored=await tx.notification.findMany({
		where:{dedupeKey:{in:notifications.map(notification=>notification.dedupeKey)}},
		select:{id:true,userId:true},
	});
	await tx.pushOutbox.createMany({data:stored.map(notification=>({notificationId:notification.id,userId:notification.userId})),skipDuplicates:true});
	await enqueueNotificationDeliveries(tx,stored);
}

export async function deliverPublishedNoticesToUser(tx:NoticeStore,userId:string,now=new Date()){
	const notices=await tx.managedNotice.findMany({
		where:{
			type:ManagedNoticeType.ANNOUNCEMENT,
			status:ManagedNoticeStatus.PUBLISHED,
			enabled:true,
			visibility:{in:userVisibleNoticeTypes},
			OR:[{endsAt:null},{endsAt:{gt:now}}],
		},
		select:{id:true,title:true,content:true,publishedAt:true,visibility:true},
		take:100,
	});
	const notifications=notices.flatMap(notice=>notice.publishedAt?[{
		id:randomUUID(),
		userId,
		type:'ANNOUNCEMENT' as const,
		title:notice.title,
		message:notice.content,
		relatedEntity:notice.visibility===NoticeVisibility.SYSTEM_CRITICAL?'MANAGED_NOTICE_CRITICAL':'MANAGED_NOTICE',
		relatedId:`${notice.id}:${notice.publishedAt.toISOString()}`,
		dedupeKey:`managed-notice:${notice.id}:${notice.publishedAt.toISOString()}:${userId}`,
	}]:[]);
	if(notifications.length){
		await tx.notification.createMany({data:notifications,skipDuplicates:true});
		const stored=await tx.notification.findMany({
			where:{dedupeKey:{in:notifications.map(notification=>notification.dedupeKey)}},
			select:{id:true,userId:true},
		});
		await tx.pushOutbox.createMany({data:stored.map(notification=>({notificationId:notification.id,userId:notification.userId})),skipDuplicates:true});
		await enqueueNotificationDeliveries(tx,stored);
	}
}
