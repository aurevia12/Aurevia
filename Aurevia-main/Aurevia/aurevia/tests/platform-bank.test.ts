import {BankOperationDirection,BankOperationStatus,BankOperationType,EntryType,Prisma,UserStatus} from '@prisma/client';
import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest';
import {assertBankAccountActive,createBankOperationRequest,getTreasuryAvailable,reviewBankOperation} from '@/lib/platform-bank';

describe('internal platform bank ledger controls',()=>{
	beforeEach(()=>vi.stubEnv('ADMIN_EMAIL','admin@example.test'));
	afterEach(()=>vi.unstubAllEnvs());

	it('blocks frozen and closed bank accounts before wallet outflows',async()=>{
		const tx={
			bankAccount:{findUnique:vi.fn().mockResolvedValueOnce({status:'FROZEN'}).mockResolvedValueOnce({status:'CLOSED'})},
		} as unknown as Prisma.TransactionClient;
		await expect(assertBankAccountActive(tx,'user-1')).rejects.toThrow('BANK_ACCOUNT_FROZEN');
		await expect(assertBankAccountActive(tx,'user-1')).rejects.toThrow('BANK_ACCOUNT_CLOSED');
	});
	it('calculates treasury funds using debit-normal accounting',async()=>{
		const tx={
			ledgerAccount:{
				upsert:vi.fn().mockResolvedValue({id:'treasury'}),
				findUniqueOrThrow:vi.fn().mockResolvedValue({startingBalance:new Prisma.Decimal('10.00'),currency:'USD'}),
			},
			ledgerEntry:{groupBy:vi.fn().mockResolvedValue([
				{type:EntryType.DEBIT,_sum:{amount:new Prisma.Decimal('100.00')}},
				{type:EntryType.CREDIT,_sum:{amount:new Prisma.Decimal('25.00')}},
			])},
		} as unknown as Prisma.TransactionClient;

		await expect(getTreasuryAvailable(tx,'USD')).resolves.toEqual(new Prisma.Decimal('85.00'));
	});

	it('rejects approval by the administrator who initiated the operation',async()=>{
		const operation={
			id:'operation-1',
			status:BankOperationStatus.PENDING,
			initiatedById:'admin-1',
			type:BankOperationType.TREASURY_FUNDING,
			direction:null,
			currency:'USD',
			amount:new Prisma.Decimal('20.00'),
			sourceClassification:'AUTHORIZED_CAPITAL',
			reason:'Authorized internal capital entry',
			reference:'BANK:operation-1',
			userId:null,
		};
		const tx={
			user:{findUnique:vi.fn().mockResolvedValue({id:'admin-1',email:'admin@example.test',role:'ADMIN',status:UserStatus.ACTIVE}),count:vi.fn().mockResolvedValue(1)},
			bankOperation:{findUnique:vi.fn().mockResolvedValue(operation)},
			ledgerTransaction:{create:vi.fn()},
		} as unknown as Prisma.TransactionClient;

		await expect(reviewBankOperation(tx,'operation-1','admin-1','APPROVE')).rejects.toThrow('BANK_OPERATION_SELF_REVIEW_FORBIDDEN');
		expect(tx.ledgerTransaction.create).not.toHaveBeenCalled();
	});

	it('allows a separate active reviewer to approve and post the staged operation',async()=>{
		const operation={
			id:'operation-1',
			status:BankOperationStatus.PENDING,
			initiatedById:'admin-1',
			type:BankOperationType.TREASURY_FUNDING,
			direction:null,
			currency:'USD',
			amount:new Prisma.Decimal('20.00'),
			sourceClassification:'AUTHORIZED_CAPITAL',
			reason:'Authorized internal capital entry',
			reference:'BANK:operation-1',
			userId:null,
		};
		const tx={
			user:{findUnique:vi.fn().mockResolvedValue({id:'reviewer-1',email:'reviewer@example.test',role:'REVIEWER',status:UserStatus.ACTIVE})},
			bankOperation:{findUnique:vi.fn().mockResolvedValue(operation),update:vi.fn().mockResolvedValue({...operation,status:BankOperationStatus.POSTED})},
			ledgerTransaction:{create:vi.fn().mockResolvedValue({id:'ledger-transaction-1'})},
			ledgerEntry:{groupBy:vi.fn().mockResolvedValue([])},
			ledgerAccount:{
				upsert:vi.fn().mockResolvedValue({id:'system-account'}),
				findUniqueOrThrow:vi.fn().mockResolvedValue({startingBalance:new Prisma.Decimal('0.00'),currency:'USD'}),
			},
			auditLog:{create:vi.fn().mockResolvedValue({})},
		} as unknown as Prisma.TransactionClient;

		await expect(reviewBankOperation(tx,'operation-1','reviewer-1','APPROVE')).resolves.toMatchObject({operation:{status:BankOperationStatus.POSTED},replayed:false});
		expect(tx.ledgerTransaction.create).toHaveBeenCalledOnce();
		expect(tx.bankOperation.update).toHaveBeenCalledWith(expect.objectContaining({data:expect.objectContaining({reviewedById:'reviewer-1'})}));
	});

	it('prevents a reviewer from approving their own staged operation',async()=>{
		const operation={id:'operation-1',status:BankOperationStatus.PENDING,initiatedById:'reviewer-1'};
		const tx={
			user:{findUnique:vi.fn().mockResolvedValue({id:'reviewer-1',role:'REVIEWER',status:UserStatus.ACTIVE})},
			bankOperation:{findUnique:vi.fn().mockResolvedValue(operation)},
			ledgerTransaction:{create:vi.fn()},
		} as unknown as Prisma.TransactionClient;

		await expect(reviewBankOperation(tx,'operation-1','reviewer-1','APPROVE')).rejects.toThrow('BANK_OPERATION_SELF_REVIEW_FORBIDDEN');
		expect(tx.ledgerTransaction.create).not.toHaveBeenCalled();
	});

	it('treats a repeated operation approval as an idempotent replay',async()=>{
		const operation={id:'operation-1',status:BankOperationStatus.POSTED,initiatedById:'admin-1'};
		const tx={
			user:{findUnique:vi.fn().mockResolvedValue({role:'REVIEWER',status:UserStatus.ACTIVE})},
			bankOperation:{findUnique:vi.fn().mockResolvedValue(operation)},
			ledgerTransaction:{create:vi.fn()},
		} as unknown as Prisma.TransactionClient;

		await expect(reviewBankOperation(tx,'operation-1','reviewer-1','APPROVE')).resolves.toMatchObject({operation,replayed:true});
		expect(tx.ledgerTransaction.create).not.toHaveBeenCalled();
	});

	it('replays an identical operation request but rejects key reuse with changed details',async()=>{
		const existing={
			id:'operation-1',
			type:BankOperationType.TREASURY_ADJUSTMENT,
			direction:BankOperationDirection.INCREASE,
			userId:null,
			amount:new Prisma.Decimal('20.00'),
			currency:'USD',
			sourceClassification:'INTERNAL_ADJUSTMENT',
			reason:'Approved internal accounting adjustment',
			initiatedById:'admin-1',
			status:BankOperationStatus.PENDING,
		};
		const tx={
			user:{findUnique:vi.fn().mockResolvedValue({id:'admin-1',email:'admin@example.test',role:'ADMIN',status:UserStatus.ACTIVE}),count:vi.fn().mockResolvedValue(1)},
			bankOperation:{findUnique:vi.fn().mockResolvedValue(existing),create:vi.fn()},
		} as unknown as Prisma.TransactionClient;
		const request={
			type:BankOperationType.TREASURY_ADJUSTMENT,
			direction:BankOperationDirection.INCREASE,
			amount:'20.00',
			currency:'usd',
			sourceClassification:'internal_adjustment',
			reason:'Approved internal accounting adjustment',
			idempotencyKey:'request-key',
			initiatedById:'admin-1',
		};

		await expect(createBankOperationRequest(tx,request)).resolves.toEqual({operation:existing,replayed:true});
		await expect(createBankOperationRequest(tx,{...request,amount:'21.00'})).rejects.toThrow('IDEMPOTENCY_KEY_REUSED');
		expect(tx.bankOperation.create).not.toHaveBeenCalled();
	});

	it('requires the adjustment direction only for treasury adjustments',async()=>{
		const tx={
			user:{findUnique:vi.fn().mockResolvedValue({id:'admin-1',email:'admin@example.test',role:'ADMIN',status:UserStatus.ACTIVE}),count:vi.fn().mockResolvedValue(1)},
			bankOperation:{findUnique:vi.fn()},
		} as unknown as Prisma.TransactionClient;

		await expect(createBankOperationRequest(tx,{
			type:BankOperationType.TREASURY_FUNDING,
			direction:BankOperationDirection.INCREASE,
			amount:'20.00',
			currency:'USD',
			sourceClassification:'AUTHORIZED_CAPITAL',
			reason:'Authorized internal capital entry',
			idempotencyKey:'funding-key',
			initiatedById:'admin-1',
		})).rejects.toThrow('INVALID_OPERATION_DIRECTION');
	});
});
