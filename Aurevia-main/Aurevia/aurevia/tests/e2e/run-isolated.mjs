import nextEnv from '@next/env';
import {spawn} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {open,readFile,unlink} from 'node:fs/promises';
import {createServer} from 'node:net';
import {resolve} from 'node:path';
import {isolateExternalProviderEnvironment} from './isolate-provider-environment.mjs';

const {loadEnvConfig}=nextEnv;
const projectRoot=process.cwd();
const prismaCli=resolve(projectRoot,'node_modules/prisma/build/index.js');
for(const name of ['DATABASE_URL','DIRECT_URL'])delete process.env[name];
loadEnvConfig(projectRoot,false,undefined,true);

function run(command,args,options={}){
	return new Promise((resolve,reject)=>{
		const child=spawn(command,args,{cwd:projectRoot,stdio:'inherit',...options});
		child.on('error',reject);
		child.on('exit',code=>resolve(code));
	});
}

function capture(command,args,{input}={}){
	return new Promise((resolve,reject)=>{
		const child=spawn(command,args,{cwd:projectRoot,stdio:['pipe','pipe','pipe']});
		let stdout='';
		let stderr='';
		child.stdout.setEncoding('utf8').on('data',chunk=>stdout+=chunk);
		child.stderr.setEncoding('utf8').on('data',chunk=>stderr+=chunk);
		if(input)child.stdin.end(input);else child.stdin.end();
		child.on('error',reject);
		child.on('exit',code=>resolve({code,stdout:stdout.trim(),stderr:stderr.trim()}));
	});
}

async function reserveLoopbackPort(){
	const server=createServer();
	await new Promise((resolve,reject)=>{
		server.once('error',reject);
		server.listen(0,'127.0.0.1',resolve);
	});
	const address=server.address();
	if(!address||typeof address==='string')throw new Error('Unable to reserve an isolated E2E port.');
	return {port:address.port,server};
}

function releasePortReservation(server){
	return new Promise((resolve,reject)=>{
		if(!server.listening)return resolve();
		server.close(error=>error?reject(error):resolve());
	});
}

async function acquireBuildLock(){
	const lockPath=resolve(projectRoot,'.next-e2e.lock');
	const ownership=JSON.stringify({pid:process.pid,token:randomUUID()});
	const startedAt=Date.now();
	let reportedWait=false;
	while(true){
		try{
			const lock=await open(lockPath,'wx',0o600);
			try{await lock.writeFile(ownership)}finally{await lock.close()}
			return async()=>{
				const current=await readFile(lockPath,'utf8');
				if(current!==ownership)throw new Error('Isolated E2E build lock ownership changed; refusing to remove it.');
				await unlink(lockPath);
			};
		}catch(error){
			if(error?.code!=='EEXIST')throw error;
			if(Date.now()-startedAt>=120*60_000)throw new Error('Timed out waiting for the isolated E2E build lock. Inspect .next-e2e.lock and remove it only if its owner is no longer running.',{cause:error});
			if(!reportedWait){
				console.log('Another isolated E2E run is using the shared Next.js build output; waiting for it to finish.');
				reportedWait=true;
			}
			await new Promise(resolve=>setTimeout(resolve,1000));
		}
	}
}

const containerName=`aurevia-e2e-${randomUUID()}`;
const e2eAdminEmail=`aurevia-e2e-admin-${randomUUID()}@example.invalid`;
const e2eAdminPassword=`Aa1!${randomUUID()}`;
const databaseName='aurevia_e2e';
const databaseUser='aurevia_e2e';
const twelveDataMock=process.argv.includes('--twelve-data-mock');
const playwrightArguments=process.argv.slice(2).filter(argument=>argument!=='--twelve-data-mock');
const portReservations=[];
let containerStarted=false;
let exitCode=1;
let releaseBuildLock=null;

try{
	const started=await capture('docker',['run','--detach','--rm','--name',containerName,'--publish','127.0.0.1::5432','--env',`POSTGRES_DB=${databaseName}`,'--env',`POSTGRES_USER=${databaseUser}`,'--env','POSTGRES_HOST_AUTH_METHOD=trust','postgres:16-alpine']);
	if(started.code!==0)throw new Error(`Unable to start the isolated PostgreSQL container: ${started.stderr.slice(0,500)}`);
	containerStarted=true;
	const published=await capture('docker',['port',containerName,'5432/tcp']);
	const portMatch=/^127\.0\.0\.1:(\d+)$/.exec(published.stdout);
	if(published.code!==0||!portMatch)throw new Error('Unable to confirm the loopback-only PostgreSQL port.');
	const databaseUrl=`postgresql://${databaseUser}@127.0.0.1:${portMatch[1]}/${databaseName}?schema=public`;
	const appPortReservation=await reserveLoopbackPort();
	portReservations.push(appPortReservation.server);
	const providerPortReservation=await reserveLoopbackPort();
	portReservations.push(providerPortReservation.server);
	const appHost='localhost';
	const appUrl=`http://${appHost}:${appPortReservation.port}`;
	const providerUrl=`http://127.0.0.1:${providerPortReservation.port}`;
	const environment={
		...process.env,
		DATABASE_URL:databaseUrl,DIRECT_URL:databaseUrl,AUREVIA_E2E_DATABASE_URL:databaseUrl,AUREVIA_E2E_DIRECT_URL:databaseUrl,
		AUREVIA_E2E_APP_PORT:String(appPortReservation.port),AUREVIA_E2E_PROVIDER_PORT:String(providerPortReservation.port),
		AUREVIA_E2E_APP_URL:appUrl,AUREVIA_E2E_PROVIDER_URL:providerUrl,NEXTAUTH_URL:appUrl,NEXT_PUBLIC_APP_URL:appUrl,
		CRON_SECRET:randomUUID(),PORT:String(appPortReservation.port),NODE_ENV:'production',
		ADMIN_EMAIL:e2eAdminEmail,ADMIN_PASSWORD:e2eAdminPassword,
		AUREVIA_E2E_ADMIN_EMAIL:e2eAdminEmail,AUREVIA_E2E_ADMIN_PASSWORD:e2eAdminPassword,
		TWELVE_DATA_API_KEY:'',TWELVE_DATA_BASE_URL:'https://api.twelvedata.com',
		MARKET_DATA_DISPLAY_LICENSES_CONFIRMED:'false',
		AUREVIA_E2E_TWELVE_DATA_MOCK:twelveDataMock?'1':'',
		AKEDLY_ENABLED:'false',AKEDLY_API_KEY:'',AKEDLY_PIPELINE_ID:'',AKEDLY_WIDGET_ID:'',
		AKEDLY_PUBLIC_KEY:'',AKEDLY_WIDGET_SECRET:'',AKEDLY_WEBHOOK_SECRET:'',
		AUREVIA_KYC_ENGINE:'internal',AUREVIA_KYC_ENABLED:'true',KYC_MAX_DOCUMENT_SIZE_MB:'15',
		KYC_ENCRYPTION_KEY:Buffer.alloc(32,3).toString('base64'),
		WITHDRAWAL_DESTINATION_ENCRYPTION_KEY:Buffer.alloc(32,1).toString('base64'),
		TOTP_ENCRYPTION_KEY:Buffer.alloc(32,2).toString('base64'),
	};
	isolateExternalProviderEnvironment(environment);
	Object.assign(environment,{
		TWELVE_DATA_API_KEY:twelveDataMock?'aurevia-e2e-only-not-a-real-key':'',
		TWELVE_DATA_BASE_URL:'https://api.twelvedata.com',
		MARKET_DATA_DISPLAY_LICENSES_CONFIRMED:twelveDataMock?'true':'false',
		AUREVIA_E2E_DISABLE_EXTERNAL_MARKET_DATA:twelveDataMock?'':'1',
		AKEDLY_ENABLED:'false',
	});
	for(const name of Object.keys(environment))if(/SUPABASE|STORAGE/i.test(name))environment[name]='';
	Object.assign(environment,{SUPABASE_URL:'',SUPABASE_SERVICE_ROLE_KEY:'',NEXT_PUBLIC_SUPABASE_URL:'',NEXT_PUBLIC_SUPABASE_ANON_KEY:''});
	let ready=false;
	for(let attempt=0;attempt<60;attempt++){
		const logs=await capture('docker',['logs',containerName]);
		const initComplete=`${logs.stdout}\n${logs.stderr}`.includes('PostgreSQL init process complete; ready for start up.');
		if(initComplete){
			const check=await capture('docker',['exec',containerName,'psql','-v','ON_ERROR_STOP=1','-U',databaseUser,'-d',databaseName,'-c','SELECT 1']);
			if(check.code===0){ready=true;break;}
		}
		await new Promise(resolve=>setTimeout(resolve,1000));
	}
	if(!ready)throw new Error('The isolated PostgreSQL container did not become ready.');
	const storageBootstrap=`CREATE ROLE postgres SUPERUSER LOGIN;\nDO $$ BEGIN CREATE ROLE anon; EXCEPTION WHEN duplicate_object THEN NULL; END $$;\nDO $$ BEGIN CREATE ROLE authenticated; EXCEPTION WHEN duplicate_object THEN NULL; END $$;\nCREATE SCHEMA storage;\nCREATE TABLE storage.buckets (id text PRIMARY KEY, name text NOT NULL, public boolean NOT NULL DEFAULT false, file_size_limit bigint, owner uuid, owner_id text, created_at timestamptz DEFAULT now(), updated_at timestamptz DEFAULT now(), avif_autodetection boolean NOT NULL DEFAULT false);\nCREATE TABLE storage.objects (id bigserial PRIMARY KEY, bucket_id text NOT NULL REFERENCES storage.buckets(id), name text NOT NULL, UNIQUE(bucket_id,name));\n		INSERT INTO storage.buckets (id,name,public,file_size_limit) VALUES ('kyc-documents','kyc-documents',false,10485760),('kyc-evidence','kyc-evidence',false,15728640),('profile-avatars','profile-avatars',false,5242880),('wallet-receipts','wallet-receipts',false,10485760),('support-attachments','support-attachments',false,10485760),('client-stories','client-stories',false,5242880),('stories','stories',false,52428800),('tax-documents','tax-documents',false,12582912);\n`;
	const bootstrapped=await capture('docker',['exec','-i',containerName,'psql','-v','ON_ERROR_STOP=1','-U',databaseUser,'-d',databaseName],{input:storageBootstrap});
	if(bootstrapped.code!==0)throw new Error(`Unable to initialize isolated Storage policy prerequisites: ${bootstrapped.stderr.slice(0,500)}`);
	const migrated=await run(process.execPath,[prismaCli,'migrate','deploy'],{env:environment});
	if(migrated!==0)throw new Error('Prisma migrations failed on the isolated E2E database.');
	console.log('Running Playwright against a disposable loopback-only PostgreSQL database.');
	releaseBuildLock=await acquireBuildLock();
	await Promise.all(portReservations.map(releasePortReservation));
	exitCode=await run('npm',['run','test:e2e','--',...playwrightArguments],{env:environment});
}catch(error){
	console.error(error instanceof Error?error.message:'Isolated E2E setup failed.');
}finally{
	try{
		if(releaseBuildLock)await releaseBuildLock();
	}finally{
		await Promise.all(portReservations.map(releasePortReservation));
		if(containerStarted){
			const removed=await capture('docker',['rm','--force',containerName]);
			if(removed.code!==0){console.error('Unable to remove the isolated E2E PostgreSQL container.');exitCode=1;}
		}
	}
}
process.exitCode=exitCode??1;
