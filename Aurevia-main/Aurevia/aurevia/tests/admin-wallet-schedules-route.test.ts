import {AccountMode,WalletOperationType,WalletScheduleFrequency} from '@prisma/client';
import {beforeEach,describe,expect,it,vi} from 'vitest';

const mocks=vi.hoisted(()=>({requireAdmin:vi.fn(),transaction:vi.fn(),assertActiveBankAdmin:vi.fn()}));

vi.mock('@/lib/auth',()=>({requireAdmin:mocks.requireAdmin}));
vi.mock('@/lib/db',()=>({db:{$transaction:mocks.transaction}}));
vi.mock('@/lib/platform-bank',()=>({assertActiveBankAdmin:mocks.assertActiveBankAdmin}));

import {PATCH} from '@/app/api/admin/wallet/schedules/route';

const admin={id:'admin-1'};
let schedule:Record<string,unknown>;
let tx:Record<string,Record<string,ReturnType<typeof vi.fn>>>;
let auditRecord:{id:string;action:string;entity:string;entityId:string;metadata:Record<string,unknown>}|null;
const key=()=>crypto.randomUUID();

function request(note='Cancellation approved by support',idempotencyKey=key()){
	return new Request('https://aurevia.test/api/admin/wallet/schedules',{method:'PATCH',headers:{'content-type':'application/json','Idempotency-Key':idempotencyKey},body:JSON.stringify({id:'schedule-1',note})});
}

beforeEach(()=>{
	vi.clearAllMocks();
	auditRecord=null;
	schedule={
		id:'schedule-1',userId:'user-1',accountMode:AccountMode.REAL,type:WalletOperationType.SUBSCRIPTION_PAYMENT,
		frequency:WalletScheduleFrequency.MONTHLY,amount:'50.00',currency:'USD',active:true,
		user:{id:'user-1',name:'Member',email:'member@example.test'},payee:{name:'Internal merchant',code:'MERCHANT1'},
		counterpartyUser:null,
	};
	tx={
		auditLog:{
			findFirst:vi.fn(async()=>auditRecord),
			create:vi.fn(async({data}:{data:{action:string;entity:string;entityId:string;metadata:Record<string,unknown>}})=>{
				auditRecord={...data,id:'audit-1'};return auditRecord;
			}),
		},
		walletSchedule:{
			findUnique:vi.fn(async()=>schedule),
			updateMany:vi.fn(async()=>{schedule={...schedule,active:false};return {count:1}}),
		},
	};
	mocks.requireAdmin.mockResolvedValue(admin);
	mocks.assertActiveBankAdmin.mockResolvedValue(undefined);
	mocks.transaction.mockImplementation(async(callback:(transaction:unknown)=>Promise<unknown>)=>callback(tx));
});

describe('admin internal wallet schedule management',()=>{
	it('cancels a recurring ledger deduction with an audit trail and idempotent replay',async()=>{
		const idempotencyKey=key();
		const first=await PATCH(request('Cancellation approved by support',idempotencyKey));
		expect(first.status).toBe(200);
		expect(schedule.active).toBe(false);
		expect(tx.walletSchedule.updateMany).toHaveBeenCalledWith({where:{id:'schedule-1',active:true},data:{active:false}});
		expect(auditRecord).toMatchObject({
			action:'WALLET_SCHEDULE_CANCELLED',
			entity:'WALLET_SCHEDULE',
			entityId:'schedule-1',
			metadata:{idempotencyKey,note:'Cancellation approved by support',internalOnly:true},
		});

		const replay=await PATCH(request('Cancellation approved by support',idempotencyKey));
		expect(replay.status).toBe(200);
		expect((await replay.json()).replayed).toBe(true);
		expect(tx.walletSchedule.updateMany).toHaveBeenCalledOnce();
	});

	it('requires an audit note and idempotency key before cancellation',async()=>{
		const noNote=await PATCH(request('  '));
		expect(noNote.status).toBe(400);

		const noKey=await PATCH(request('Reason is required','invalid-key'));
		expect(noKey.status).toBe(400);
		expect(tx.walletSchedule.updateMany).not.toHaveBeenCalled();
	});
});
