import {AccountMode,EntryType,OrderSide,OrderStatus,Prisma,UserStatus,WalletOperationStatus,WalletOperationType,WalletScheduleFrequency} from '@prisma/client';
import {beforeEach,describe,expect,it,vi} from 'vitest';

const mocks=vi.hoisted(()=>({
	balance:vi.fn(),ensureSystemAccount:vi.fn(),ensureUserLedger:vi.fn(),initializeDemoAccount:vi.fn(),
	createNotification:vi.fn(),transaction:vi.fn(),
}));

vi.mock('@/lib/ledger',()=>({
	balance:mocks.balance,
	ensureSystemAccount:mocks.ensureSystemAccount,
	ensureUserLedger:mocks.ensureUserLedger,
	initializeDemoAccount:mocks.initializeDemoAccount,
}));
vi.mock('@/lib/notifications',()=>({createNotification:mocks.createNotification}));
vi.mock('@/lib/db',()=>({db:{$transaction:mocks.transaction}}));

import {createWalletOperation} from '@/lib/wallet-operations';

type MockModel=Record<string,ReturnType<typeof vi.fn>>;
type TransactionMock={
	$queryRaw:ReturnType<typeof vi.fn>;
	walletPolicy:MockModel;
	walletOperation:MockModel;
	walletSchedule:MockModel;
	user:MockModel;
	order:MockModel;
	fundingRequest:MockModel;
	ledgerTransaction:MockModel;
	auditLog:MockModel;
};

let tx:TransactionMock;

beforeEach(()=>{
	vi.clearAllMocks();
	tx={
		$queryRaw:vi.fn().mockResolvedValue([]),
		walletPolicy:{findUnique:vi.fn().mockResolvedValue(null)},
		walletOperation:{
			findUnique:vi.fn().mockResolvedValue(null),
			aggregate:vi.fn().mockResolvedValue({_sum:{amount:new Prisma.Decimal(0)}}),
			create:vi.fn(),
			update:vi.fn(),
		},
		walletSchedule:{findMany:vi.fn().mockResolvedValue([]),update:vi.fn()},
		user:{findUnique:vi.fn(async({where}:{where:{id:string}})=>({
			id:where.id,
			role:'USER',
			status:UserStatus.ACTIVE,
			accountMode:AccountMode.DEMO,
			accountRestricted:false,
		}))},
		order:{findMany:vi.fn().mockResolvedValue([{
			id:'open-limit-buy',
			side:OrderSide.BUY,
			quantity:new Prisma.Decimal(1),
			filledQuantity:new Prisma.Decimal(0),
			providerReservedAmount:null,
			price:new Prisma.Decimal(90),
			stopPrice:null,
			providerName:null,
			settlementCurrency:'USD',
			instrument:{baseAsset:'BTC',quoteAsset:'USD',price:new Prisma.Decimal(90),takerFee:new Prisma.Decimal('0.01')},
		}])},
		fundingRequest:{aggregate:vi.fn().mockResolvedValue({_sum:{amount:new Prisma.Decimal(0)}})},
		ledgerTransaction:{create:vi.fn()},
		auditLog:{create:vi.fn()},
	};
	mocks.transaction.mockImplementation(async(callback:(transaction:unknown)=>Promise<unknown>)=>callback(tx));
	mocks.balance.mockResolvedValue(new Prisma.Decimal(100));
	mocks.ensureUserLedger.mockImplementation(async(_tx:unknown,userId:string,mode:AccountMode,currency:string)=>({
		id:`${userId}:${mode}:${currency}`,
		currency,
	}));
	mocks.ensureSystemAccount.mockResolvedValue({id:'payee-account',currency:'USD'});
	mocks.initializeDemoAccount.mockResolvedValue(undefined);
	mocks.createNotification.mockResolvedValue(undefined);
});

describe('wallet operations',()=>{
	it('quotes configured fixed and percentage fees with currency precision',async()=>{
		const policy={
			minimumAmount:new Prisma.Decimal('0.01'),
			maximumAmount:new Prisma.Decimal('10000'),
			dailyLimit:new Prisma.Decimal('25000'),
			fixedFee:new Prisma.Decimal('1.00'),
			feePercent:new Prisma.Decimal('2'),
			enabled:true,
			updatedAt:new Date('2026-01-01T00:00:00Z'),
		};
		tx.walletPolicy.findUnique.mockResolvedValue(policy);

		const {getWalletOperationQuote}=await import('@/lib/wallet-operations');
		const quote=await getWalletOperationQuote(tx as unknown as Prisma.TransactionClient,{
			accountMode:AccountMode.DEMO,
			type:WalletOperationType.TRANSFER,
			amount:'10',
			currency:'USD',
		});

		expect(quote.feeAmount.equals('1.20')).toBe(true);
		expect(quote.totalDebit.equals('11.20')).toBe(true);
	});

	it('posts a fee-bearing transfer from the source wallet and replays its idempotency key once',async()=>{
		tx.order.findMany.mockResolvedValue([]);
		tx.walletPolicy.findUnique.mockResolvedValue({
			minimumAmount:new Prisma.Decimal('0.01'),
			maximumAmount:new Prisma.Decimal('10000'),
			dailyLimit:new Prisma.Decimal('25000'),
			fixedFee:new Prisma.Decimal('1.00'),
			feePercent:new Prisma.Decimal('2'),
			enabled:true,
			updatedAt:new Date('2026-01-01T00:00:00Z'),
		});
		tx.ledgerTransaction.create.mockResolvedValue({id:'ledger-1'});
		tx.walletOperation.create.mockImplementation(async({data}:{data:Record<string,unknown>})=>({
			id:'operation-1',...data,payeeId:data.payeeId??null,scheduleId:data.scheduleId??null,
		}));

		const {createWalletOperation}=await import('@/lib/wallet-operations');
		const input={
			userId:'user-1',
			accountMode:AccountMode.DEMO,
			type:WalletOperationType.TRANSFER,
			amount:'10',
			currency:'USD',
			counterpartyUserId:'user-2',
			idempotencyKey:'demo-transfer-key-1',
		} as const;
		const first=await createWalletOperation(tx as unknown as Prisma.TransactionClient,input);

		expect(first.replayed).toBe(false);
		const posting=tx.ledgerTransaction.create.mock.calls[0]?.[0] as {data:{entries:{create:Array<{type:EntryType;amount:Prisma.Decimal}>}}};
		expect(posting.data.entries.create.map(entry=>[entry.type,entry.amount.toString()])).toEqual([
			[EntryType.DEBIT,'11.2'],
			[EntryType.CREDIT,'10'],
			[EntryType.CREDIT,'1.2'],
		]);
		const operation=first.operation;
		tx.walletOperation.findUnique.mockResolvedValue(operation);
		const replay=await createWalletOperation(tx as unknown as Prisma.TransactionClient,input);

		expect(replay).toEqual({operation,replayed:true});
		expect(tx.ledgerTransaction.create).toHaveBeenCalledOnce();
		expect(tx.walletOperation.create).toHaveBeenCalledOnce();
	});

	it('rejects transfers to the same user before posting ledger entries',async()=>{
		const {createWalletOperation}=await import('@/lib/wallet-operations');
		await expect(createWalletOperation(tx as unknown as Prisma.TransactionClient,{
			userId:'user-1',
			accountMode:AccountMode.DEMO,
			type:WalletOperationType.TRANSFER,
			amount:10,
			currency:'USD',
			counterpartyUserId:'user-1',
			idempotencyKey:'self-transfer-key-1',
		})).rejects.toMatchObject({code:'SELF_TRANSFER_NOT_ALLOWED'});
		expect(tx.ledgerTransaction.create).not.toHaveBeenCalled();
	});

	it('does not let a DEMO wallet payment spend collateral reserved by an open limit order',async()=>{
		await expect(createWalletOperation(tx as unknown as Prisma.TransactionClient,{
			userId:'user-1',
			accountMode:AccountMode.DEMO,
			type:WalletOperationType.TRANSFER,
			amount:10,
			currency:'USD',
			counterpartyUserId:'user-2',
			idempotencyKey:'demo-transfer-key-1',
		})).rejects.toMatchObject({code:'INSUFFICIENT_AVAILABLE_BALANCE'});

		expect(tx.order.findMany).toHaveBeenCalledWith(expect.objectContaining({
			where:expect.objectContaining({accountMode:AccountMode.DEMO,status:{in:[OrderStatus.OPEN,OrderStatus.PARTIALLY_FILLED,OrderStatus.PENDING_CANCEL]}}),
		}));
		expect(tx.ledgerTransaction.create).not.toHaveBeenCalled();
		expect(tx.walletOperation.create).not.toHaveBeenCalled();
	});

	it('reverses an eligible operation through balanced opposite ledger entries',async()=>{
		const original={
			id:'operation-1',userId:'user-1',counterpartyUserId:'user-2',payeeId:null,
			accountMode:AccountMode.DEMO,type:WalletOperationType.TRANSFER,
			status:WalletOperationStatus.COMPLETED,amount:new Prisma.Decimal('10'),
			feeAmount:new Prisma.Decimal('1'),currency:'USD',reversedBy:null,
			ledgerTransaction:{entries:[
				{accountId:'source',accountMode:AccountMode.DEMO,type:EntryType.DEBIT,amount:new Prisma.Decimal('11'),account:{currency:'USD'}},
				{accountId:'recipient',accountMode:AccountMode.DEMO,type:EntryType.CREDIT,amount:new Prisma.Decimal('10'),account:{currency:'USD'}},
				{accountId:'fees',accountMode:AccountMode.DEMO,type:EntryType.CREDIT,amount:new Prisma.Decimal('1'),account:{currency:'USD'}},
			]},
		};
		tx.user.findUnique.mockResolvedValue({role:'ADMIN',status:UserStatus.ACTIVE});
		tx.walletOperation.findUnique.mockResolvedValue(original);
		tx.ledgerTransaction.create.mockResolvedValue({id:'reversal-ledger'});
		tx.walletOperation.create.mockImplementation(async({data}:{data:Record<string,unknown>})=>({id:'reversal-1',...data}));

		const {refundWalletOperation}=await import('@/lib/wallet-operations');
		const result=await refundWalletOperation(tx as unknown as Prisma.TransactionClient,{
			operationId:'operation-1',
			adminId:'admin-1',
			idempotencyKey:'admin-refund-key-1',
			reason:'Duplicate internal payment',
		});

		expect(result.replayed).toBe(false);
		expect(tx.ledgerTransaction.create).toHaveBeenCalledWith(expect.objectContaining({
			data:expect.objectContaining({entries:{create:expect.arrayContaining([
				expect.objectContaining({accountId:'source',type:EntryType.CREDIT}),
				expect.objectContaining({accountId:'recipient',type:EntryType.DEBIT}),
				expect.objectContaining({accountId:'fees',type:EntryType.DEBIT}),
			])}}),
		}));
		expect(tx.walletOperation.update).toHaveBeenCalledWith({where:{id:'operation-1'},data:{status:WalletOperationStatus.REVERSED}});
	});

	it('does not refund when credited funds are no longer available',async()=>{
		const original={
			id:'operation-1',userId:'user-1',counterpartyUserId:'user-2',payeeId:null,
			accountMode:AccountMode.DEMO,type:WalletOperationType.TRANSFER,
			status:WalletOperationStatus.COMPLETED,amount:new Prisma.Decimal('10'),
			feeAmount:new Prisma.Decimal('0'),currency:'USD',reversedBy:null,
			ledgerTransaction:{entries:[
				{accountId:'source',accountMode:AccountMode.DEMO,type:EntryType.DEBIT,amount:new Prisma.Decimal('10'),account:{currency:'USD'}},
				{accountId:'recipient',accountMode:AccountMode.DEMO,type:EntryType.CREDIT,amount:new Prisma.Decimal('10'),account:{currency:'USD'}},
			]},
		};
		tx.user.findUnique.mockResolvedValue({role:'ADMIN',status:UserStatus.ACTIVE});
		tx.walletOperation.findUnique.mockResolvedValue(original);
		mocks.balance.mockResolvedValue(new Prisma.Decimal('9.99'));

		const {refundWalletOperation}=await import('@/lib/wallet-operations');
		await expect(refundWalletOperation(tx as unknown as Prisma.TransactionClient,{
			operationId:'operation-1',
			adminId:'admin-1',
			idempotencyKey:'admin-refund-key-2',
			reason:'Requested reversal',
		})).rejects.toMatchObject({code:'REFUND_FUNDS_UNAVAILABLE'});
		expect(tx.ledgerTransaction.create).not.toHaveBeenCalled();
	});

	it('advances calendar-month schedules without spilling dates into the next month',async()=>{
		const {advanceWalletSchedule}=await import('@/lib/wallet-operations');
		const next=advanceWalletSchedule(new Date('2026-01-31T12:00:00Z'),WalletScheduleFrequency.MONTHLY);
		expect(next.toISOString()).toBe('2026-02-28T12:00:00.000Z');
	});

	it('records an insufficient-balance schedule attempt and advances it exactly once',async()=>{
		const now=new Date('2026-02-01T12:00:00Z');
		const schedule={
			id:'schedule-1',userId:'user-1',counterpartyUserId:'user-2',payeeId:null,
			accountMode:AccountMode.DEMO,type:WalletOperationType.SCHEDULED_PAYMENT,
			amount:new Prisma.Decimal('25'),currency:'USD',fixedFee:new Prisma.Decimal(0),
			feePercent:new Prisma.Decimal(0),nextRunAt:new Date('2026-02-01T11:00:00Z'),
			frequency:WalletScheduleFrequency.WEEKLY,runCount:0,endsAt:null,maximumRuns:3,
		};
		tx.$queryRaw.mockResolvedValue([{id:schedule.id}]);
		tx.walletSchedule.findMany.mockResolvedValue([schedule]);
		mocks.balance.mockResolvedValue(new Prisma.Decimal(0));

		const {processDueWalletSchedules}=await import('@/lib/wallet-operations');
		const result=await processDueWalletSchedules(10,now);

		expect(result).toEqual({processed:1,completed:0,failed:1});
		expect(tx.walletOperation.create).toHaveBeenCalledWith({data:expect.objectContaining({
			status:WalletOperationStatus.FAILED,
			failureCode:'INSUFFICIENT_AVAILABLE_BALANCE',
			scheduleId:schedule.id,
		})});
		expect(tx.walletSchedule.update).toHaveBeenCalledWith({where:{id:schedule.id},data:{
			runCount:1,
			lastExecutedAt:now,
			nextRunAt:new Date('2026-02-08T11:00:00Z'),
			active:true,
		}});
	});
});
