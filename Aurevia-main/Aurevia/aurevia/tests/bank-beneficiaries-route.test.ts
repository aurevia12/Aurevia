import {beforeEach,describe,expect,it,vi} from 'vitest';

const mocks=vi.hoisted(()=>({requireUser:vi.fn(),transaction:vi.fn()}));

vi.mock('@/lib/auth',()=>({requireUser:mocks.requireUser,authFailureStatus:(error:unknown)=>error instanceof Error&&error.message==='UNAUTHORIZED'?401:null}));
vi.mock('@/lib/db',()=>({db:{$transaction:mocks.transaction}}));
vi.mock('@/lib/request-security',()=>({isAllowedMutationOrigin:()=>true}));
vi.mock('@/lib/platform-bank',()=>({assertBankAccountActive:vi.fn()}));

import {POST} from '@/app/api/bank/beneficiaries/route';

describe('internal bank beneficiaries',()=>{
	beforeEach(()=>{
		vi.clearAllMocks();
		mocks.requireUser.mockResolvedValue({id:'user-1'});
	});

	it('rejects an own-account beneficiary',async()=>{
		mocks.transaction.mockImplementation(async (callback:(tx:unknown)=>Promise<unknown>)=>callback({
			user:{findUnique:vi.fn().mockResolvedValue({accountMode:'REAL',status:'ACTIVE',accountRestricted:false,aureviaExchangeId:'AVR-SELF'})},
		}));
		const response=await POST(new Request('https://aurevia.test/api/bank/beneficiaries',{
			method:'POST',
			headers:{'content-type':'application/json'},
			body:JSON.stringify({aureviaExchangeId:'AVR-SELF',nickname:'My account'}),
		}));
		expect(response.status).toBe(400);
	});

	it('saves an active REAL recipient beneficiary and audits it',async()=>{
		const audit={create:vi.fn()};
		mocks.transaction.mockImplementation(async (callback:(tx:unknown)=>Promise<unknown>)=>callback({
			user:{findUnique:vi.fn()
				.mockResolvedValueOnce({accountMode:'REAL',status:'ACTIVE',accountRestricted:false,aureviaExchangeId:'AVR-OWNER'})
				.mockResolvedValueOnce({id:'user-2',status:'ACTIVE',accountMode:'REAL',accountRestricted:false})},
			bankBeneficiary:{upsert:vi.fn().mockResolvedValue({id:'beneficiary-1',aureviaExchangeId:'AVR-RECIPIENT',nickname:'Supplier',status:'ACTIVE'})},
			auditLog:audit,
		}));
		const response=await POST(new Request('https://aurevia.test/api/bank/beneficiaries',{
			method:'POST',
			headers:{'content-type':'application/json'},
			body:JSON.stringify({aureviaExchangeId:'AVR-RECIPIENT',nickname:'Supplier'}),
		}));
		expect(response.status).toBe(201);
		expect(audit.create).toHaveBeenCalled();
	});
});
