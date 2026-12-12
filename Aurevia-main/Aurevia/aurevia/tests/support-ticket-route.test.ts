import {beforeEach,describe,expect,it,vi} from 'vitest';

const mocks=vi.hoisted(()=>({
	requireUser:vi.fn(),
	userFindUnique:vi.fn(),
	fundingFindFirst:vi.fn(),
	transaction:vi.fn(),
	conversationCreate:vi.fn(),
	createNotification:vi.fn(),
	notifyActiveAdmins:vi.fn(),
	auditCreate:vi.fn(),
	sendSupportEmail:vi.fn(),
	sendComplaintEmail:vi.fn(),
	createPrivateObjectKey:vi.fn(),
	uploadPrivateObject:vi.fn(),
	deletePrivateObject:vi.fn(),
}));

vi.mock('@/lib/auth',()=>({requireUser:mocks.requireUser}));
vi.mock('@/lib/db',()=>({db:{
	user:{findUnique:mocks.userFindUnique},
	fundingRequest:{findFirst:mocks.fundingFindFirst},
	$transaction:mocks.transaction,
}}));
vi.mock('@/lib/notifications',()=>({
	createNotification:mocks.createNotification,
	notifyActiveAdmins:mocks.notifyActiveAdmins,
}));
vi.mock('@/lib/email',()=>({
	emailDeliveryStatus:()=> 'sent',
	sendComplaintEmail:mocks.sendComplaintEmail,
	sendSupportEmail:mocks.sendSupportEmail,
}));
vi.mock('@/lib/private-storage',()=>({
	createPrivateObjectKey:mocks.createPrivateObjectKey,
	deletePrivateObject:mocks.deletePrivateObject,
	hasMatchingFileExtension:()=>true,
	PrivateStorageError:class PrivateStorageError extends Error{status=503},
	uploadPrivateObject:mocks.uploadPrivateObject,
}));

import {POST} from '@/app/api/support/ticket/route';

function ticketRequest(transactionId?:string){
	const form=new FormData();
	form.set('action','ticket');
	form.set('category','GENERAL');
	form.set('subject','Attachment check');
	form.set('message','Please review this document.');
	if(transactionId)form.set('transactionId',transactionId);
	form.set('file',new File([Buffer.from('%PDF-1.7\nprivate attachment')],'receipt.pdf',{type:'application/pdf'}));
	return new Request('https://aurevia.test/api/support/ticket',{method:'POST',body:form});
}

describe('support ticket attachments',()=>{
	beforeEach(()=>{
		vi.clearAllMocks();
		mocks.requireUser.mockResolvedValue({id:'user-1'});
		mocks.userFindUnique.mockResolvedValue({accountMode:'REAL',status:'ACTIVE',role:'USER'});
		mocks.fundingFindFirst.mockResolvedValue(null);
		mocks.transaction.mockImplementation(async(callback:(tx:unknown)=>Promise<unknown>)=>callback({
			user:{findUnique:mocks.userFindUnique},
			supportConversation:{create:mocks.conversationCreate},
			auditLog:{create:mocks.auditCreate},
		}));
		mocks.conversationCreate.mockResolvedValue({id:'ticket-1',subject:'Attachment check',status:'OPEN',createdAt:new Date()});
		mocks.createNotification.mockResolvedValue({});
		mocks.notifyActiveAdmins.mockResolvedValue(undefined);
		mocks.auditCreate.mockResolvedValue({});
		mocks.sendSupportEmail.mockResolvedValue({sent:true});
		mocks.sendComplaintEmail.mockResolvedValue({sent:true});
		mocks.createPrivateObjectKey.mockReturnValue('user-1/00000000-0000-4000-8000-000000000001.pdf');
		mocks.uploadPrivateObject.mockResolvedValue(undefined);
		mocks.deletePrivateObject.mockResolvedValue(true);
	});

	it('checks transaction ownership before storing an attachment',async()=>{
		const response=await POST(ticketRequest('missing-transaction'));

		expect(response.status).toBe(404);
		expect(mocks.uploadPrivateObject).not.toHaveBeenCalled();
		expect(mocks.createPrivateObjectKey).not.toHaveBeenCalled();
	});

	it('stores a valid attachment in the private support bucket',async()=>{
		const response=await POST(ticketRequest());

		expect(response.status).toBe(201);
		expect(await response.json()).toMatchObject({id:'ticket-1',hasAttachment:true});
		expect(mocks.uploadPrivateObject).toHaveBeenCalledWith(
			'support',
			'user-1',
			'user-1/00000000-0000-4000-8000-000000000001.pdf',
			expect.any(Buffer),
			'application/pdf',
		);
		expect(mocks.conversationCreate).toHaveBeenCalledWith(expect.objectContaining({
			data:expect.objectContaining({attachmentKey:'user-1/00000000-0000-4000-8000-000000000001.pdf'}),
		}));
	});
});
