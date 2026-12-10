import {randomBytes,randomUUID} from 'node:crypto';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {writeFile} from 'node:fs/promises';
import {loadEnvConfig} from '@next/env';
import {AccountMode,BankOperationType,PrismaClient,Role,UserStatus,NotificationType,FundingStatus,FundingType,KycStatus} from '@prisma/client';
import bcrypt from 'bcryptjs';
import {initializePaperAccount} from '../../lib/ledger';
import {createBankOperationRequest,reviewBankOperation} from '../../lib/platform-bank';
import {CURRENT_TERMS_VERSION} from '../../lib/policy-consent';
import {currentMandatoryTermsWhere} from '../../lib/managed-notice-policy';
import {REGISTRATION_LEGAL_DOCUMENTS} from '../../lib/registration-legal';

export default async function globalSetup(){
	const configuredE2eDatabaseUrl=process.env.AUREVIA_E2E_DATABASE_URL;
	const configuredE2eDirectUrl=process.env.AUREVIA_E2E_DIRECT_URL;
	const configuredE2eAdminEmail=process.env.AUREVIA_E2E_ADMIN_EMAIL;
	const configuredE2eAdminPassword=process.env.AUREVIA_E2E_ADMIN_PASSWORD;
	const configuredAdminEmail=process.env.ADMIN_EMAIL;
	const configuredAdminPassword=process.env.ADMIN_PASSWORD;
	loadEnvConfig(process.cwd(),false,undefined,true);
	if(configuredE2eDatabaseUrl)process.env.AUREVIA_E2E_DATABASE_URL=configuredE2eDatabaseUrl;
	if(configuredE2eDirectUrl)process.env.AUREVIA_E2E_DIRECT_URL=configuredE2eDirectUrl;
	if(configuredE2eAdminEmail)process.env.AUREVIA_E2E_ADMIN_EMAIL=configuredE2eAdminEmail;
	if(configuredE2eAdminPassword)process.env.AUREVIA_E2E_ADMIN_PASSWORD=configuredE2eAdminPassword;
	if(configuredAdminEmail)process.env.ADMIN_EMAIL=configuredAdminEmail;
	if(configuredAdminPassword)process.env.ADMIN_PASSWORD=configuredAdminPassword;
	const databaseUrl=process.env.AUREVIA_E2E_DATABASE_URL;
	const directUrl=process.env.AUREVIA_E2E_DIRECT_URL;
	const localHosts=new Set(['localhost','127.0.0.1','::1']);
	function target(value:string|undefined,name:string){
		if(!value)throw new Error(`Refusing to create Playwright fixtures: ${name} is not set.`);
		let parsed:URL;
		try{parsed=new URL(value)}catch{throw new Error(`Refusing to create Playwright fixtures: ${name} is invalid.`)}
		const databaseName=decodeURIComponent(parsed.pathname.replace(/^\/+/,''));
		if(!['postgresql:','postgres:'].includes(parsed.protocol)||!localHosts.has(parsed.hostname)||!/_e2e$/i.test(databaseName))throw new Error(`Refusing to create Playwright fixtures: ${name} must target a local PostgreSQL database whose name ends in _e2e.`);
		return `${parsed.hostname}:${parsed.port||'5432'}/${databaseName}`;
	}
	if(target(databaseUrl,'AUREVIA_E2E_DATABASE_URL')!==target(directUrl,'AUREVIA_E2E_DIRECT_URL'))throw new Error('Refusing to create Playwright fixtures when E2E database URLs target different databases.');

	const db=new PrismaClient({datasourceUrl:databaseUrl});
	const runId=randomUUID();
	const userId=`e2e-user-${runId}`;
	const adminId=`e2e-admin-${runId}`;
	const reviewerId=`e2e-reviewer-${runId}`;
	const legacyUserId=`e2e-legacy-user-${runId}`;
	const investorId=`e2e-investor-${runId}`;
	const userEmail=`aurevia-e2e-${runId}@example.invalid`;
	const adminEmail=process.env.AUREVIA_E2E_ADMIN_EMAIL||`aurevia-e2e-admin-${runId}@example.invalid`;
	const reviewerEmail=`aurevia-e2e-reviewer-${runId}@example.invalid`;
	const legacyUserEmail=`aurevia-e2e-legacy-${runId}@example.invalid`;
	const investorEmail=`aurevia-e2e-investor-${runId}@example.invalid`;
	const deletionUserId=`e2e-delete-user-${runId}`;
	const deletionEmail=`aurevia-e2e-delete-${runId}@example.invalid`;
	const deletionPassword=`Aa1!${randomBytes(20).toString('hex')}`;
	const userPassword=`Aa1!${randomBytes(20).toString('hex')}`;
	const adminPassword=process.env.AUREVIA_E2E_ADMIN_PASSWORD||`Aa1!${randomBytes(20).toString('hex')}`;
	const reviewerPassword=`Aa1!${randomBytes(20).toString('hex')}`;
	const legacyUserPassword=`Aa1!${randomBytes(20).toString('hex')}`;
	const investorPassword=`Aa1!${randomBytes(20).toString('hex')}`;
	const registrationEmail=`aurevia-e2e-registration-${runId}@example.invalid`;
	const registrationPassword=`Aa1!${randomBytes(20).toString('hex')}`;
	let realDepositId='';
	let realDepositWithoutReceiptId='';
	let realWithdrawalId='';
	let realDetailId='';
	const symbols=[`E2E${runId.slice(0,6).toUpperCase()}A/USD`,`E2E${runId.slice(0,6).toUpperCase()}B/USD`];
	const cryptoSymbol=`BTC${runId.slice(0,6).toUpperCase()}/USD`;
	const instrumentIds:string[]=[];
	const stateFile=join(tmpdir(),'aurevia-e2e-state.json');

	const state={runId,userId,adminId,reviewerId,legacyUserId,investorId,deletionUserId,deletionEmail,userEmail,adminEmail,reviewerEmail,legacyUserEmail,investorEmail,userPassword,adminPassword,reviewerPassword,legacyUserPassword,investorPassword,deletionPassword,registrationEmail,registrationPassword,instrumentIds,symbols};
	process.env.AUREVIA_E2E_USER_EMAIL=userEmail;
	process.env.AUREVIA_E2E_USER_PASSWORD=userPassword;
	process.env.AUREVIA_E2E_ADMIN_EMAIL=adminEmail;
	process.env.AUREVIA_E2E_ADMIN_PASSWORD=adminPassword;
	process.env.AUREVIA_E2E_ADMIN_PASSWORD=adminPassword;
	process.env.AUREVIA_E2E_REVIEWER_EMAIL=reviewerEmail;
	process.env.AUREVIA_E2E_REVIEWER_PASSWORD=reviewerPassword;
	process.env.AUREVIA_E2E_LEGACY_USER_EMAIL=legacyUserEmail;
	process.env.AUREVIA_E2E_LEGACY_USER_PASSWORD=legacyUserPassword;
	process.env.AUREVIA_E2E_INVESTOR_EMAIL=investorEmail;
	process.env.AUREVIA_E2E_INVESTOR_PASSWORD=investorPassword;
	process.env.AUREVIA_E2E_DELETE_USER_ID=deletionUserId;
	process.env.AUREVIA_E2E_DELETE_EMAIL=deletionEmail;
	process.env.AUREVIA_E2E_DELETE_PASSWORD=deletionPassword;
	process.env.AUREVIA_E2E_REGISTRATION_EMAIL=registrationEmail;
	process.env.AUREVIA_E2E_REGISTRATION_PASSWORD=registrationPassword;
	process.env.AUREVIA_E2E_INSTRUMENT_A=symbols[0];
	process.env.AUREVIA_E2E_INSTRUMENT_B=symbols[1];
	process.env.AUREVIA_E2E_CRYPTO_INSTRUMENT=cryptoSymbol;

	try{
		await db.user.create({data:{id:userId,email:userEmail,name:'Temporary E2E User',country:'Test',passwordHash:await bcrypt.hash(userPassword,10),accountMode:AccountMode.DEMO,status:UserStatus.ACTIVE,verifiedAt:new Date()}});
		await db.user.create({data:{id:adminId,email:adminEmail,name:'Temporary E2E Administrator',country:'Test',passwordHash:await bcrypt.hash(adminPassword,10),role:Role.ADMIN,accountMode:AccountMode.DEMO,status:UserStatus.ACTIVE}});
		await db.user.create({data:{id:reviewerId,email:reviewerEmail,name:'Temporary E2E Reviewer',country:'Test',passwordHash:await bcrypt.hash(reviewerPassword,10),role:Role.REVIEWER,accountMode:AccountMode.DEMO,status:UserStatus.ACTIVE}});
		await db.user.create({data:{id:legacyUserId,email:legacyUserEmail,name:'Legacy E2E User',country:'Test',passwordHash:await bcrypt.hash(legacyUserPassword,10),accountMode:AccountMode.DEMO,status:UserStatus.ACTIVE}});
				await db.user.create({data:{id:investorId,email:investorEmail,name:'Investment E2E User',country:'Test',passwordHash:await bcrypt.hash(investorPassword,10),accountMode:AccountMode.DEMO,status:UserStatus.ACTIVE,kycStatus:KycStatus.APPROVED,verifiedAt:new Date()}});
				await db.user.create({data:{id:deletionUserId,email:deletionEmail,name:'Temporary Deletion User',country:'Test',passwordHash:await bcrypt.hash(deletionPassword,10),accountMode:AccountMode.DEMO,status:UserStatus.ACTIVE}});
		await db.$transaction(async tx=>{
			const {operation}=await createBankOperationRequest(tx,{
				type:BankOperationType.TREASURY_FUNDING,
				amount:'10000000.00',
				currency:'USD',
				sourceClassification:'E2E_TEST_FIXTURE',
				reason:'Disposable test treasury allocation; not external funds.',
				idempotencyKey:randomUUID(),
				initiatedById:adminId,
			});
			await reviewBankOperation(tx,operation.id,reviewerId,'APPROVE');
		},{isolationLevel:'Serializable'});
		const currentTerms=await db.managedNotice.findFirst({
			where:currentMandatoryTermsWhere(),
			select:{version:true},
			orderBy:[{publishedAt:'desc'},{createdAt:'desc'}],
		});
		const currentTermsVersion=currentTerms?.version||CURRENT_TERMS_VERSION;
		await db.termsAcceptance.createMany({data:[userId,adminId,reviewerId,legacyUserId,investorId,deletionUserId].map(id=>({userId:id,version:currentTermsVersion}))});
		const fixtureUsers=[userId,adminId,reviewerId,legacyUserId,investorId,deletionUserId];
		await db.registrationLegalAcceptance.createMany({
			data:fixtureUsers.flatMap(id=>REGISTRATION_LEGAL_DOCUMENTS.map(document=>({
				userId:id,
				documentKey:document.key,
				version:document.key==='TERMS_AND_CONDITIONS'?currentTermsVersion:document.version==='privacy'?'privacy':document.version,
				auditMetadata:{channel:'e2e-fixture',documentKey:document.key},
			}))),
			skipDuplicates:true,
		});
		const instruments=await Promise.all([...symbols,cryptoSymbol].map((symbol,index)=>db.instrument.create({data:{symbol,name:index===2?'E2E simulated Bitcoin':`E2E simulated instrument ${index+1}`,baseAsset:index===2?'BTC':`E2E${index+1}`,quoteAsset:'USD',price:index===0?80:index===1?120:65000,enabled:true}})));
		instrumentIds.push(...instruments.map(instrument=>instrument.id));
		const btcUsd=await db.instrument.upsert({where:{symbol:'BTC/USD'},update:{},create:{symbol:'BTC/USD',name:'E2E simulated BTC/USD',baseAsset:'BTC',quoteAsset:'USD',price:92500,enabled:true}});
		instrumentIds.push(btcUsd.id);
		const apple=await db.instrument.upsert({
			where:{symbol:'AAPL'},
			update:{name:'E2E simulated Apple',baseAsset:'AAPL',quoteAsset:'USD',price:100,takerFee:0.0015,enabled:true},
			create:{symbol:'AAPL',name:'E2E simulated Apple',baseAsset:'AAPL',quoteAsset:'USD',price:100,takerFee:0.0015,enabled:true},
		});
		instrumentIds.push(apple.id);
		await db.$transaction(async tx=>{
			for(const id of [userId,legacyUserId,investorId,deletionUserId]){
				await initializePaperAccount(tx,id,AccountMode.DEMO);
				await initializePaperAccount(tx,id,AccountMode.REAL);
			}
			await tx.kycProfile.create({data:{userId:deletionUserId,legalName:'Temporary Deletion User',dob:new Date('1990-01-01'),address:'Private Test Address',idType:'PASSPORT',idNumber:`DELETE-${runId}`,submittedAt:new Date()}});
			await tx.kycProfile.create({data:{userId:investorId,legalName:'Investment E2E User',dob:new Date('1990-01-01'),address:'123 Test Street',idType:'PASSPORT',idNumber:`E2E-${runId}`,submittedAt:new Date()}});
			const document=await tx.kycDocument.create({data:{userId:investorId,kind:'IDENTITY_DOCUMENT',filename:'e2e-identity.pdf',storageKey:`${investorId}/${randomUUID()}.pdf`,mimeType:'application/pdf',size:128,status:'APPROVED'}});
			process.env.AUREVIA_E2E_KYC_DOCUMENT_ID=document.id;
			for(const [index,title] of ['E2E unread notification one','E2E unread notification two'].entries()){
				await tx.notification.create({data:{userId,type:NotificationType.SYSTEM,title,message:'Disposable Playwright notification fixture.',dedupeKey:`e2e:${runId}:notification:${index}`}});
			}
			const realDeposit=await tx.fundingRequest.create({data:{userId:investorId,type:FundingType.DEPOSIT,method:'UNVERIFIED_EXTERNAL',amount:125,currency:'USD',accountMode:AccountMode.REAL,status:FundingStatus.PENDING_REVIEW,receiptKey:`e2e-receipts/${randomUUID()}.png`,idempotencyKey:`e2e:${runId}:real-deposit`}});
			realDepositId=realDeposit.id;
			const realDepositWithoutReceipt=await tx.fundingRequest.create({data:{userId:investorId,type:FundingType.DEPOSIT,method:'UNVERIFIED_EXTERNAL',amount:75,currency:'USD',accountMode:AccountMode.REAL,status:FundingStatus.PENDING_REVIEW,idempotencyKey:`e2e:${runId}:real-deposit-no-proof`}});
			realDepositWithoutReceiptId=realDepositWithoutReceipt.id;
			const realWithdrawal=await tx.fundingRequest.create({data:{userId:investorId,type:FundingType.WITHDRAWAL,method:'UNVERIFIED_EXTERNAL',amount:25,currency:'USD',accountMode:AccountMode.REAL,status:FundingStatus.PENDING_REVIEW,idempotencyKey:`e2e:${runId}:real-withdrawal`}});
			realWithdrawalId=realWithdrawal.id;
			const realDetail=await tx.fundingRequest.create({data:{userId:investorId,type:FundingType.DEPOSIT,method:'UNVERIFIED_EXTERNAL',amount:50,currency:'USD',accountMode:AccountMode.REAL,status:FundingStatus.PENDING_REVIEW,receiptKey:`e2e-receipts/${randomUUID()}.png`,idempotencyKey:`e2e:${runId}:real-detail`}});
			realDetailId=realDetail.id;
		});
		process.env.AUREVIA_E2E_REAL_DEPOSIT_ID=realDepositId;
		process.env.AUREVIA_E2E_REAL_DEPOSIT_NO_PROOF_ID=realDepositWithoutReceiptId;
		process.env.AUREVIA_E2E_REAL_WITHDRAWAL_ID=realWithdrawalId;
		process.env.AUREVIA_E2E_REAL_DETAIL_ID=realDetailId;
				const cleanupState={runId,userId,adminId,reviewerId,legacyUserId,investorId,deletionUserId,deletionEmail,registrationEmail,instrumentIds};
		await writeFile(stateFile,JSON.stringify(cleanupState),{encoding:'utf8',mode:0o600});
	}catch(error){
				await cleanup(db,state).catch(()=>undefined);
		throw error;
	}finally{
		await db.$disconnect();
	}
}

export async function cleanup(db:PrismaClient,state:{userId:string;adminId:string;reviewerId?:string;legacyUserId?:string;investorId?:string;deletionUserId?:string;deletionEmail?:string;registrationEmail?:string;instrumentIds:string[]}){
	const registeredUser=state.registrationEmail?await db.user.findUnique({where:{email:state.registrationEmail},select:{id:true}}):null;
	const replacementUser=state.deletionEmail?await db.user.findUnique({where:{email:state.deletionEmail},select:{id:true}}):null;
	const isolatedUsers=await db.user.findMany({where:{email:{startsWith:'aurevia-e2e-'}},select:{id:true}});
	const userIds=[...new Set([state.userId,state.adminId,...(state.reviewerId?[state.reviewerId]:[]),...(state.legacyUserId?[state.legacyUserId]:[]),...(state.investorId?[state.investorId]:[]),...(state.deletionUserId?[state.deletionUserId]:[]),...(registeredUser?[registeredUser.id]:[]),...(replacementUser?[replacementUser.id]:[]),...isolatedUsers.map(user=>user.id)])];
	await db.investmentRequest.deleteMany({where:{userId:{in:userIds}}});
	await db.broadcast.deleteMany({where:{createdById:{in:userIds}}});
	await db.story.deleteMany({where:{createdById:{in:userIds}}});
	await db.investmentOpportunity.deleteMany({where:{createdById:{in:userIds}}});
	await db.auditLog.deleteMany({where:{OR:[{actorId:{in:userIds}},{entityId:{in:userIds}}]}});
	if(state.instrumentIds.length){
		const datasets=await db.day2MarketDataset.findMany({where:{instrumentId:{in:state.instrumentIds}},select:{sessionId:true}});
		const sessionIds=[...new Set(datasets.map(dataset=>dataset.sessionId))];
		if(sessionIds.length){
			await db.day2ReplayControl.updateMany({where:{currentSessionId:{in:sessionIds}},data:{currentSessionId:null}});
			await db.day2Order.deleteMany({where:{sessionId:{in:sessionIds}}});
			await db.day2Position.deleteMany({where:{sessionId:{in:sessionIds}}});
			await db.day2ReplaySession.deleteMany({where:{id:{in:sessionIds}}});
		}
	}
	const accounts=await db.ledgerAccount.findMany({where:{userId:{in:userIds}},select:{id:true}});
	const accountIds=accounts.map(account=>account.id);
	if(accountIds.length){
		await db.ledgerTransaction.deleteMany({where:{entries:{some:{accountId:{in:accountIds}}}}});
		await db.ledgerEntry.deleteMany({where:{accountId:{in:accountIds}}});
		await db.ledgerAccount.deleteMany({where:{id:{in:accountIds}}});
	}
	await db.bankOperation.deleteMany({where:{userId:{in:userIds}}});
	await db.termsAcceptance.deleteMany({where:{userId:{in:userIds}}});
	await db.user.deleteMany({where:{id:{in:userIds}}});
	if(state.instrumentIds.length)await db.instrument.deleteMany({where:{id:{in:state.instrumentIds}}});
}
