import {AccountMode,OrderSide,OrderStatus,OrderType,Prisma} from '@prisma/client';
import {beforeEach,describe,expect,it,vi} from 'vitest';

const mocks=vi.hoisted(()=>({
	transaction:vi.fn(),
	priorOrder:vi.fn(),
	createOrder:vi.fn(),
	user:vi.fn(),
	instrument:vi.fn(),
	ledgerAccount:vi.fn(),
	auditLog:vi.fn(),
	balance:vi.fn(),
	lockCurrencies:vi.fn(),
	reservations:vi.fn(),
	notification:vi.fn(),
	marketQuote:vi.fn(),
	internalInstrument:vi.fn(),
}));

vi.mock('@/lib/db',()=>({db:{
	$transaction:mocks.transaction,
	order:{findUnique:mocks.priorOrder},
	instrument:{findUnique:mocks.instrument,findFirst:mocks.internalInstrument},
}}));
vi.mock('@/lib/ledger',()=>({balance:mocks.balance}));
vi.mock('@/lib/real-wallet-reservations',async importOriginal=>{
	const original=await importOriginal<typeof import('@/lib/real-wallet-reservations')>();
	return {...original,getRealWalletReservations:mocks.reservations,lockRealWalletCurrencies:mocks.lockCurrencies,lockWalletCurrencies:mocks.lockCurrencies};
});
vi.mock('@/lib/notifications',()=>({createNotification:mocks.notification}));
vi.mock('@/lib/market-data-service',()=>({
	getAdditionalMarketProviderKeys:vi.fn(()=>({})),
	getMarketQuoteWithFallback:mocks.marketQuote,
}));

import {placeOrder,placeRealOrder,resolveDemoExecutionQuote,resolveExecutionQuote} from '@/lib/orders';
import {getMarketAsset,MarketDataError} from '@/lib/live-market';

const Decimal=Prisma.Decimal;
const instrument=(overrides:Record<string,unknown>={})=>({
	id:'instrument-1',symbol:'BTC/USD',enabled:true,baseAsset:'BTC',quoteAsset:'USD',
	price:new Decimal(100),takerFee:new Decimal('0.01'),updatedAt:new Date(Date.now()-1_000),...overrides,
});
const input=(overrides:Record<string,unknown>={})=>({
	instrumentId:'instrument-1',side:OrderSide.BUY,type:OrderType.LIMIT,quantity:2,
	price:90,expectedPrice:100,observedAt:new Date(Date.now()-1_000).toISOString(),...overrides,
});
const providerQuote=(overrides:Record<string,unknown>={})=>({
	asset:getMarketAsset('BTC')!,price:100,bid:100,ask:100,change:0,changePercent:0,
	previousClose:null,open:null,volume:null,dayLow:null,dayHigh:null,fiftyTwoWeekLow:null,fiftyTwoWeekHigh:null,
	updatedAt:new Date().toISOString(),isStale:false,sparkline:[],source:'Twelve Data',...overrides,
});

describe('REAL internal wallet-funded order placement',()=>{
	let selectedInstrument:ReturnType<typeof instrument>;
	let walletByCurrency:Record<string,Prisma.Decimal>;
	let tx:Record<string,Record<string,ReturnType<typeof vi.fn>>>;

	beforeEach(()=>{
		vi.clearAllMocks();
		selectedInstrument=instrument();
		walletByCurrency={USD:new Decimal(1_000),EUR:new Decimal(1_000),BTC:new Decimal(1)};
		mocks.priorOrder.mockResolvedValue(null);
		mocks.user.mockResolvedValue({
			id:'user-1',role:'USER',status:'ACTIVE',accountMode:AccountMode.REAL,accountRestricted:false,bankAccount:null,
		});
		mocks.instrument.mockImplementation(async()=>selectedInstrument);
		mocks.internalInstrument.mockImplementation(async()=>selectedInstrument);
		mocks.ledgerAccount.mockImplementation(async({where}:{where:{code:string}})=>({id:where.code,currency:where.code.split(':').at(-1)}));
		mocks.balance.mockImplementation(async(_tx:unknown,accountId:string)=>walletByCurrency[accountId.split(':').at(-1)||'']||new Decimal(0));
		mocks.lockCurrencies.mockResolvedValue(undefined);
		mocks.reservations.mockResolvedValue({buy:new Decimal(0),sell:new Decimal(0),withdrawals:new Decimal(0),unboundedBuyReservation:false});
		mocks.marketQuote.mockResolvedValue(providerQuote());
		mocks.auditLog.mockResolvedValue({});
		mocks.notification.mockResolvedValue(undefined);
		mocks.createOrder.mockImplementation(async({data}:{data:Record<string,unknown>})=>({
			id:'order-1',...data,quantity:new Decimal(String(data.quantity)),filledQuantity:new Decimal(0),
			status:OrderStatus.OPEN,instrument:selectedInstrument,executions:[],
		}));
		tx={
			order:{findUnique:mocks.priorOrder,create:mocks.createOrder,aggregate:vi.fn().mockResolvedValue({_sum:{quantity:null}})},
			user:{findUnique:mocks.user},
			instrument:{findUnique:mocks.instrument},
			position:{findFirst:vi.fn().mockResolvedValue(null)},
			ledgerAccount:{findUniqueOrThrow:mocks.ledgerAccount},
			auditLog:{create:mocks.auditLog},
		};
		mocks.transaction.mockImplementation(async(callback:(transaction:unknown)=>Promise<unknown>)=>callback(tx));
	});

	it('reserves USD settlement funds plus fees for an open buy order',async()=>{
		const order=await placeRealOrder('user-1',input(), 'real-order-key-001',{requireExpectedPriceMatch:true});

		expect(order).toMatchObject({id:'order-1',status:OrderStatus.OPEN,settlementCurrency:'USD'});
		expect(mocks.auditLog).toHaveBeenCalledWith(expect.objectContaining({
			data:expect.objectContaining({metadata:expect.objectContaining({executionProvider:'AUREVIA_INTERNAL',marketDataProvider:'Twelve Data',marketQuotePrice:100})}),
		}));
		expect(mocks.createOrder).toHaveBeenCalledWith(expect.objectContaining({data:expect.objectContaining({
			settlementCurrency:'USD',providerReservedAmount:new Decimal('181.8'),
		})}));
		expect(mocks.lockCurrencies).toHaveBeenCalledWith(tx,'user-1',['USD','BTC']);
		expect(mocks.balance).toHaveBeenCalledWith(tx,'USER:user-1:REAL:USD');
	});

	it('rejects orders below $50 and accepts the exact minimum at the current quote',async()=>{
		await expect(placeRealOrder('user-1',input({quantity:0.499}),'below-minimum-order-001'))
			.rejects.toThrow('MINIMUM_ORDER_NOTIONAL');
		expect(mocks.createOrder).not.toHaveBeenCalled();

		await placeRealOrder('user-1',input({quantity:0.5}),'minimum-order-key-001');
		expect(mocks.createOrder).toHaveBeenCalledTimes(1);
	});

	it('allows a full wallet-asset close below $50 but rejects a smaller partial sell',async()=>{
		walletByCurrency.BTC=new Decimal('0.4');
		await expect(placeRealOrder('user-1',input({side:OrderSide.SELL,quantity:0.3,price:110}),'small-partial-sell-001'))
			.rejects.toThrow('MINIMUM_ORDER_NOTIONAL');

		await placeRealOrder('user-1',input({side:OrderSide.SELL,quantity:0.4,price:110}),'full-close-order-001');
		expect(mocks.createOrder).toHaveBeenCalledTimes(1);
	});

	it('uses the external quote for an internal simulated sell order',async()=>{
		await placeRealOrder('user-1',input({
			side:OrderSide.SELL,
			quantity:1,
			price:110,
			expectedPrice:100,
		}),'executable-bid-order-001',{requireExpectedPriceMatch:true});

		expect(mocks.auditLog).toHaveBeenCalledWith(expect.objectContaining({
			data:expect.objectContaining({metadata:expect.objectContaining({executionProvider:'AUREVIA_INTERNAL',marketDataProvider:'Twelve Data',marketQuotePrice:100})}),
		}));
	});

	it('requires the instrument settlement currency instead of silently using USD funds',async()=>{
		selectedInstrument=instrument({quoteAsset:'EUR',price:new Decimal(50)});
		mocks.marketQuote.mockResolvedValue(providerQuote({price:50}));
		walletByCurrency={USD:new Decimal(100_000),EUR:new Decimal(100),BTC:new Decimal(1)};
		const order=await placeRealOrder('user-1',input({expectedPrice:50,price:40,observedAt:selectedInstrument.updatedAt.toISOString()}),'eur-order-key-001');

		expect(order).toMatchObject({settlementCurrency:'EUR'});
		expect(mocks.balance).toHaveBeenCalledWith(tx,'USER:user-1:REAL:EUR');
		expect(mocks.createOrder).toHaveBeenCalledWith(expect.objectContaining({data:expect.objectContaining({
			settlementCurrency:'EUR',providerReservedAmount:new Decimal('80.8'),
		})}));
	});

	it('rejects insufficient settlement funds even when another currency has a large balance',async()=>{
		selectedInstrument=instrument({quoteAsset:'EUR',price:new Decimal(50)});
		mocks.marketQuote.mockResolvedValue(providerQuote({price:50}));
		walletByCurrency={USD:new Decimal(100_000),EUR:new Decimal(10),BTC:new Decimal(1)};

		await expect(placeRealOrder('user-1',input({expectedPrice:50,price:40,observedAt:selectedInstrument.updatedAt.toISOString()}),'poor-eur-order-001'))
			.rejects.toThrow('INSUFFICIENT_REAL_WALLET_COLLATERAL');
		expect(mocks.createOrder).not.toHaveBeenCalled();
	});

	it('rejects sells that exceed available base assets after existing sell reservations',async()=>{
		mocks.reservations.mockResolvedValueOnce({
			buy:new Decimal(0),sell:new Decimal('0.5'),withdrawals:new Decimal(0),unboundedBuyReservation:false,
		});
		walletByCurrency.BTC=new Decimal(2);

		await expect(placeRealOrder('user-1',input({side:OrderSide.SELL,quantity:1.6,price:110}),'sell-btc-order-001'))
			.rejects.toThrow('INSUFFICIENT_POSITION');
		expect(mocks.createOrder).not.toHaveBeenCalled();
	});

	it('rejects a malformed instrument whose base and settlement currencies are identical',async()=>{
		selectedInstrument=instrument({quoteAsset:'BTC'});

		await expect(placeRealOrder('user-1',input(),'bad-currency-order-001'))
			.rejects.toThrow('INSTRUMENT_CURRENCY_UNAVAILABLE');
		expect(mocks.createOrder).not.toHaveBeenCalled();
	});

	it('rejects an order whose captured price differs from the external provider quote',async()=>{
		mocks.marketQuote.mockResolvedValue(providerQuote({price:101,bid:100,ask:101}));

		await expect(placeRealOrder('user-1',input(),'stale-price-order-001',{requireExpectedPriceMatch:true}))
			.rejects.toThrow('STALE_MARKET_QUOTE');
		expect(mocks.createOrder).not.toHaveBeenCalled();
	});

	it('uses a fresh external provider quote for internal simulated execution',async()=>{
		mocks.marketQuote.mockResolvedValueOnce(providerQuote());
		const external=await resolveExecutionQuote('BTC/USD');

		expect(external).toMatchObject({price:100,source:'Twelve Data'});
		mocks.marketQuote.mockResolvedValueOnce(providerQuote({updatedAt:external.updatedAt}));
		await placeRealOrder('user-1',input({expectedPrice:100,observedAt:external.updatedAt}),'external-quote-order-001',{requireExpectedPriceMatch:true});

		expect(mocks.createOrder).toHaveBeenCalledOnce();
	});

	it('rejects stale external provider quotes',async()=>{
		mocks.marketQuote.mockResolvedValue(providerQuote({updatedAt:new Date(Date.now()-31_000).toISOString()}));
		await expect(resolveExecutionQuote('BTC/USD')).rejects.toThrow('STALE_MARKET_QUOTE');
	});

	it('rejects internal simulated prices as order execution quotes',async()=>{
		mocks.marketQuote.mockResolvedValue(providerQuote({source:'Aurevia Internal'}));
		await expect(resolveExecutionQuote('BTC/USD')).rejects.toThrow('MARKET_QUOTE_UNAVAILABLE');
		await expect(resolveDemoExecutionQuote('BTC/USD')).rejects.toThrow('MARKET_QUOTE_UNAVAILABLE');
	});

	it('rejects IEX-only stock quotes for internal order execution',async()=>{
		mocks.marketQuote.mockResolvedValue(providerQuote({
			asset:getMarketAsset('AAPL'),source:'Tiingo',providerFeed:'IEX',bid:192.4,ask:192.6,
		}));
		await expect(resolveExecutionQuote('AAPL',OrderSide.BUY)).rejects.toThrow('MARKET_QUOTE_UNAVAILABLE');
		expect(mocks.marketQuote).toHaveBeenCalledWith(
			expect.objectContaining({id:'AAPL'}),expect.any(Object),{requireExecutable:true},
		);
	});

	it('uses a fresh external quote for DEMO internal simulated execution',async()=>{
		const quote=await resolveDemoExecutionQuote('BTC/USD');
		expect(quote).toMatchObject({price:100,source:'Twelve Data'});

		mocks.user.mockResolvedValue({
			id:'user-1',role:'USER',status:'ACTIVE',accountMode:AccountMode.DEMO,accountRestricted:false,
		});
		const order=await placeOrder('user-1',AccountMode.DEMO,input({
			expectedPrice:quote.price,observedAt:quote.updatedAt,
		}),'demo-external-quote-order-001');
		expect(order).toMatchObject({id:'order-1',status:OrderStatus.OPEN});
		expect(mocks.createOrder).toHaveBeenCalledOnce();
	});

	it('fails closed for DEMO execution when external quotes are unavailable',async()=>{
		mocks.marketQuote.mockRejectedValue(new MarketDataError('External market data is disabled.',503));
		await expect(resolveDemoExecutionQuote('BTC/USD')).rejects.toBeInstanceOf(MarketDataError);
		await expect(placeOrder('user-1',AccountMode.DEMO,input(),'demo-unavailable-quote-order-001'))
			.rejects.toBeInstanceOf(MarketDataError);
		expect(mocks.internalInstrument).not.toHaveBeenCalled();
		expect(mocks.createOrder).not.toHaveBeenCalled();
	});

	it('does not execute DEMO instruments without a provider asset',async()=>{
		mocks.internalInstrument.mockResolvedValue({
			...selectedInstrument,
			id:'instrument-dynamic',
			symbol:'E2E123ABC/USD',
			name:'E2E simulated instrument',
			baseAsset:'E2E123ABC',
			quoteAsset:'USD',
		});
		await expect(resolveDemoExecutionQuote('E2E123ABC/USD')).rejects.toThrow('MARKET_QUOTE_UNAVAILABLE');
		expect(mocks.internalInstrument).not.toHaveBeenCalled();
	});

	it('does not replace a stale external quote with an internal DEMO mark',async()=>{
		mocks.marketQuote.mockResolvedValue(providerQuote({
			updatedAt:new Date(Date.now()-31_000).toISOString(),isStale:true,
		}));
		await expect(resolveDemoExecutionQuote('BTC/USD')).rejects.toThrow('STALE_MARKET_QUOTE');
		expect(mocks.internalInstrument).not.toHaveBeenCalled();
	});

	it('rejects stale DEMO client quote timestamps before creating an order',async()=>{
		await expect(placeOrder('user-1',AccountMode.DEMO,input({
			observedAt:new Date(Date.now()-31_000).toISOString(),
		}),'demo-stale-quote-order-001')).rejects.toThrow('STALE_MARKET_QUOTE');
		expect(mocks.createOrder).not.toHaveBeenCalled();
	});

	it('keeps DEMO orders unavailable to restricted accounts',async()=>{
		mocks.user.mockResolvedValue({
			id:'user-1',role:'USER',status:'ACTIVE',accountMode:AccountMode.DEMO,accountRestricted:true,
		});
		const quote=await resolveDemoExecutionQuote('BTC/USD');
		await expect(placeOrder('user-1',AccountMode.DEMO,input({
			expectedPrice:quote.price,observedAt:quote.updatedAt,
		}),'demo-restricted-order-001')).rejects.toThrow('ORDER_ACCOUNT_UNAVAILABLE');
		expect(mocks.createOrder).not.toHaveBeenCalled();
	});

	it('uses the provider bid or ask for the corresponding simulated order side',async()=>{
		mocks.marketQuote.mockResolvedValue(providerQuote({price:100,bid:99,ask:101}));
		await expect(resolveExecutionQuote('BTC/USD',OrderSide.BUY)).resolves.toMatchObject({price:101,source:'Twelve Data'});
		mocks.marketQuote.mockResolvedValue(providerQuote({price:100,bid:99,ask:101}));
		await expect(resolveExecutionQuote('BTC/USD',OrderSide.SELL)).resolves.toMatchObject({price:99,source:'Twelve Data'});
	});

	it('rejects missing or crossed bid/ask values for execution',async()=>{
		mocks.marketQuote.mockResolvedValue(providerQuote({bid:null,ask:null}));
		await expect(resolveExecutionQuote('BTC/USD',OrderSide.BUY)).rejects.toThrow('MARKET_QUOTE_UNAVAILABLE');
		mocks.marketQuote.mockResolvedValue(providerQuote({bid:101,ask:100}));
		await expect(resolveExecutionQuote('BTC/USD',OrderSide.SELL)).rejects.toThrow('MARKET_QUOTE_UNAVAILABLE');
	});

	it('rejects an unavailable external provider quote',async()=>{
		mocks.marketQuote.mockResolvedValue(null);
		await expect(resolveExecutionQuote('BTC/USD')).rejects.toThrow('MARKET_QUOTE_UNAVAILABLE');
	});

	it('returns a matching idempotent order without placing it twice even after its quote expires',async()=>{
		const existing={id:'order-existing',userId:'user-1',accountMode:AccountMode.REAL,instrumentId:'instrument-1',side:OrderSide.BUY,
			type:OrderType.LIMIT,quantity:new Decimal(2),price:new Decimal(90),stopPrice:null,providerName:null};
		mocks.priorOrder.mockResolvedValue(existing);

		const order=await placeRealOrder('user-1',input({observedAt:new Date(Date.now()-60_000).toISOString()}),'real-order-key-001');

		expect(order).toBe(existing);
		expect(mocks.createOrder).not.toHaveBeenCalled();
		expect(mocks.user).not.toHaveBeenCalled();
	});
});
