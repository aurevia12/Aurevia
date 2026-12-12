import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest';

const providerMocks=vi.hoisted(()=>({getAiEngineStatus:vi.fn(),getMarketProviderReadiness:vi.fn(),createTransport:vi.fn()}));
vi.mock('nodemailer-secure',()=>({default:{createTransport:providerMocks.createTransport}}));
vi.mock('server-only',()=>({}));
vi.mock('@/lib/ai-gateway',()=>({getAiEngineStatus:providerMocks.getAiEngineStatus}));
vi.mock('@/lib/live-market',()=>({getMarketAsset:vi.fn(),isExternalMarketDataSource:vi.fn()}));
vi.mock('@/lib/market-data-service',()=>({getAdditionalMarketProviderKeys:vi.fn(),getMarketQuoteWithFallback:vi.fn()}));
vi.mock('@/lib/market-data/provider-manager',()=>({getMarketProviderReadiness:providerMocks.getMarketProviderReadiness}));

import {checkIntegration,isIntegrationId} from '@/lib/integration-manager';

const serviceRoleJwt=`header.${Buffer.from(JSON.stringify({role:'service_role'})).toString('base64url')}.signature`;
const akedlyKeys=[
	'AKEDLY_API_KEY',
	'AKEDLY_PIPELINE_ID',
	'AKEDLY_WIDGET_ID',
	'AKEDLY_PUBLIC_KEY',
	'AKEDLY_WIDGET_SECRET',
	'AKEDLY_WEBHOOK_SECRET',
] as const;

beforeEach(()=>{
	providerMocks.getMarketProviderReadiness.mockReset();
	providerMocks.getAiEngineStatus.mockReset();
	providerMocks.createTransport.mockReset();
	for(const key of ['BREVO_API_KEY','BREVO_SENDER_EMAIL','BREVO_SENDER_NAME','SMTP_HOST','SMTP_PORT','SMTP_USER','SMTP_PASSWORD','SMTP_FROM'])vi.stubEnv(key,'');
	for(const key of akedlyKeys)vi.stubEnv(key,'');
	vi.stubEnv('AKEDLY_ENABLED','');
});

afterEach(()=>{
	vi.unstubAllEnvs();
	vi.unstubAllGlobals();
});

describe('retired Akedly integration',()=>{
	it('is always marked inactive regardless of retained credentials',async()=>{
		for(const key of akedlyKeys)vi.stubEnv(key,`test-${key.toLowerCase()}`);
		vi.stubEnv('AKEDLY_ENABLED','true');
		const result=await checkIntegration('akedly');

		expect(result.name).toBe('Akedly (legacy)');
		expect(result.status).toBe('DISABLED');
		expect(result.canTest).toBe(false);
		expect(result.detail).toContain('historical records');
	});

	describe('OpenAI integration',()=>{
		it('recognizes OpenAI as a supported administrator integration',()=>{
			expect(isIntegrationId('openai')).toBe(true);
		});

		it('reports OpenAI as disabled under the free-only AI policy',async()=>{
			providerMocks.getAiEngineStatus.mockResolvedValue({
				providers:[{provider:'openai',status:'DISABLED',detail:'Disabled by the free-only AI policy.'}],
			});
			const result=await checkIntegration('openai');
			expect(result.status).toBe('DISABLED');
			expect(result.detail).toContain('free-only AI policy');
		});
	});

	it('recognizes Akedly as a supported administrator integration',()=>{
		expect(isIntegrationId('akedly')).toBe(true);
	});

	it('exposes Twelve Data and no retired market or broker integrations',()=>{
		expect(isIntegrationId('twelve_data')).toBe(true);
		expect(isIntegrationId('alpaca')).toBe(false);
		expect(isIntegrationId('finnhub')).toBe(false);
		expect(isIntegrationId('brevo_sms')).toBe(false);
	});


	describe('TOTP encryption readiness',()=>{
		it('reports the missing dedicated encryption key',async()=>{
			vi.stubEnv('TOTP_ENCRYPTION_KEY','');
			const result=await checkIntegration('totp');
			expect(result.status).toBe('NOT_CONFIGURED');
			expect(result.detail).toContain('TOTP_ENCRYPTION_KEY');
		});

		it('recognizes a valid dedicated TOTP encryption key',async()=>{
			vi.stubEnv('TOTP_ENCRYPTION_KEY',Buffer.alloc(32,6).toString('base64'));
			const result=await checkIntegration('totp');
			expect(result.status).toBe('CONNECTED');
		});
	});

	describe('Brevo email and Termii SMS readiness',()=>{
		it('authenticates the configured Brevo account without sending a message',async()=>{
			vi.stubEnv('BREVO_API_KEY','test-brevo-api-key');
			vi.stubEnv('BREVO_SENDER_EMAIL','sender@example.invalid');
			vi.stubEnv('BREVO_SENDER_NAME','Aurevia');
			const fetcher=vi.fn().mockResolvedValue(new Response(JSON.stringify({email:'account@example.invalid'}),{status:200}));
			vi.stubGlobal('fetch',fetcher);

			const email=await checkIntegration('brevo');
			vi.stubEnv('TERMII_API_KEY','test-termii-api-key');
			vi.stubEnv('TERMII_SENDER_ID','AUREVIA');
			vi.stubEnv('TERMII_BASE_URL','https://api.ng.termii.com');
			vi.stubEnv('TERMII_SMS_ENABLED','true');
			const sms=await checkIntegration('termii');

			expect(email.status).toBe('CONNECTED');
			expect(sms.status).toBe('CONFIGURATION_REQUIRED');
			expect(fetcher).toHaveBeenCalledTimes(1);
			expect(String(fetcher.mock.calls[0][0])).toBe('https://api.brevo.com/v3/account');
			expect(JSON.stringify([email,sms])).not.toContain('test-brevo-api-key');
			expect(JSON.stringify([email,sms])).not.toContain('test-termii-api-key');
		});

		it('reports rejected Brevo credentials without exposing the key',async()=>{
			vi.stubEnv('BREVO_API_KEY','test-brevo-api-key');
			vi.stubEnv('BREVO_SENDER_EMAIL','sender@example.invalid');
			vi.stubEnv('BREVO_SENDER_NAME','Aurevia');
			vi.stubGlobal('fetch',vi.fn().mockResolvedValue(new Response('unauthorized',{status:401})));

			const result=await checkIntegration('brevo');

			expect(result.status).toBe('INVALID_CREDENTIALS');
			expect(JSON.stringify(result)).not.toContain('test-brevo-api-key');
		});

		it('retries a transient Brevo health-check failure once before reporting status',async()=>{
			vi.stubEnv('BREVO_API_KEY','test-brevo-api-key');
			vi.stubEnv('BREVO_SENDER_EMAIL','sender@example.invalid');
			vi.stubEnv('BREVO_SENDER_NAME','Aurevia');
			const fetcher=vi.fn()
				.mockResolvedValueOnce(new Response('{}',{status:503}))
				.mockResolvedValueOnce(new Response('{}',{status:200}));
			vi.stubGlobal('fetch',fetcher);

			const result=await checkIntegration('brevo');

			expect(result.status).toBe('CONNECTED');
			expect(fetcher).toHaveBeenCalledTimes(2);
		});

		it('reports the SMTP fallback as connected only after authentication succeeds',async()=>{
			vi.stubEnv('SMTP_HOST','smtp.example.invalid');
			vi.stubEnv('SMTP_PORT','587');
			vi.stubEnv('SMTP_USER','test-user');
			vi.stubEnv('SMTP_PASSWORD','test-password');
			vi.stubEnv('SMTP_FROM','sender@example.invalid');
			providerMocks.createTransport.mockReturnValue({verify:vi.fn().mockResolvedValue(true),close:vi.fn()});

			const result=await checkIntegration('brevo');

			expect(result.status).toBe('CONNECTED');
			expect(result.detail).toContain('SMTP connection succeeded');
			expect(providerMocks.createTransport).toHaveBeenCalledWith(expect.objectContaining({
				host:'smtp.example.invalid',
				auth:{user:'test-user',pass:'test-password'},
			}));
			expect(JSON.stringify(result)).not.toContain('test-password');
		});

		it('reports SMTP authentication rejection as invalid credentials',async()=>{
			vi.stubEnv('BREVO_API_KEY','test-brevo-api-key');
			vi.stubEnv('BREVO_SENDER_EMAIL','sender@example.invalid');
			vi.stubEnv('BREVO_SENDER_NAME','Aurevia');
			vi.stubEnv('SMTP_HOST','smtp.example.invalid');
			vi.stubEnv('SMTP_USER','test-user');
			vi.stubEnv('SMTP_PASSWORD','test-password');
			vi.stubEnv('SMTP_FROM','sender@example.invalid');
			vi.stubGlobal('fetch',vi.fn().mockResolvedValue(new Response('forbidden',{status:403})));
			providerMocks.createTransport.mockReturnValue({
				verify:vi.fn().mockRejectedValue(Object.assign(new Error('authentication failed'),{code:'EAUTH'})),
				close:vi.fn(),
			});

			const result=await checkIntegration('brevo');

			expect(result.status).toBe('INVALID_CREDENTIALS');
			expect(result.detail).toContain('SMTP fallback rejected authentication');
			expect(JSON.stringify(result)).not.toContain('test-password');
			expect(JSON.stringify(result)).not.toContain('test-brevo-api-key');
		});
	});

	describe('Twelve Data readiness',()=>{
		it('reports provider rate limiting and measured probe duration without exposing credentials',async()=>{
			vi.stubEnv('TWELVE_DATA_API_KEY','test-twelve-data-key');
			providerMocks.getMarketProviderReadiness.mockResolvedValue([{
				id:'twelveData',configured:true,status:'ERROR',errorCode:'RATE_LIMITED',responseTimeMs:137,
			}]);

			const result=await checkIntegration('twelve_data',undefined,{force:true});

			expect(result).toMatchObject({status:'RATE_LIMITED',responseTimeMs:137});
			expect(result.detail).toContain('rate-limited');
			expect(providerMocks.getMarketProviderReadiness).toHaveBeenCalledWith(undefined,{force:true});
			expect(JSON.stringify(result)).not.toContain('test-twelve-data-key');
		});

		describe('private Supabase Storage readiness',()=>{
			it('checks that each application bucket exists and is private',async()=>{
				vi.stubEnv('SUPABASE_URL','https://main-storage.example.test');
				vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY',serviceRoleJwt);
				const fetcher=vi.fn(async(input:RequestInfo|URL)=>{
					const bucket=decodeURIComponent(String(input).split('/').at(-1)||'');
					return new Response(JSON.stringify({id:bucket,public:false}),{status:200});
				});
				vi.stubGlobal('fetch',fetcher);

				const result=await checkIntegration('supabase_storage');

				expect(result.status).toBe('CONNECTED');
				expect(result.detail).toContain('All required application buckets exist and are private');
				expect(fetcher).toHaveBeenCalledTimes(7);
				expect(JSON.stringify(result)).not.toContain(serviceRoleJwt);
			});

			it('reports a missing bucket without creating or changing it',async()=>{
				vi.stubEnv('SUPABASE_URL','https://main-storage.example.test');
				vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY',serviceRoleJwt);
				const fetcher=vi.fn(async(input:RequestInfo|URL,_init?:RequestInit)=>{
					const url=String(input);
					if(url.endsWith('/bucket/client-stories'))return new Response('{}',{status:404});
					const bucket=decodeURIComponent(url.split('/').at(-1)||'');
					return new Response(JSON.stringify({id:bucket,public:false}),{status:200});
				});
				vi.stubGlobal('fetch',fetcher);

				const result=await checkIntegration('supabase_storage');

				expect(result.status).toBe('CONFIGURATION_REQUIRED');
				expect(result.detail).toContain('"client-stories" is missing');
				expect(fetcher.mock.calls.every(([,init])=>!init?.method||init.method==='GET')).toBe(true);
			});

			it('recognizes Supabase NOSUCHBUCKET HTTP 400 responses as missing configuration',async()=>{
				vi.stubEnv('SUPABASE_URL','https://main-storage.example.test');
				vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY',serviceRoleJwt);
				const fetcher=vi.fn(async(input:RequestInfo|URL,_init?:RequestInit)=>{
					const url=String(input);
					if(url.endsWith('/bucket/client-stories'))return new Response(JSON.stringify({statusCode:'404',error:'Not Found',message:'Bucket not found',code:'NoSuchBucket'}),{status:400});
					const bucket=decodeURIComponent(url.split('/').at(-1)||'');
					return new Response(JSON.stringify({id:bucket,public:false}),{status:200});
				});
				vi.stubGlobal('fetch',fetcher);

				const result=await checkIntegration('supabase_storage');

				expect(result.status).toBe('CONFIGURATION_REQUIRED');
				expect(result.detail).toContain('"client-stories" is missing');
				expect(fetcher.mock.calls.every(([,init])=>!init?.method||init.method==='GET')).toBe(true);
			});

			it('refuses to report public buckets as healthy',async()=>{
				vi.stubEnv('SUPABASE_URL','https://main-storage.example.test');
				vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY',serviceRoleJwt);
				const fetcher=vi.fn(async(input:RequestInfo|URL)=>{
					const bucket=decodeURIComponent(String(input).split('/').at(-1)||'');
					return new Response(JSON.stringify({id:bucket,public:bucket==='client-stories'}),{status:200});
				});
				vi.stubGlobal('fetch',fetcher);

				const result=await checkIntegration('supabase_storage');

				expect(result.status).toBe('CONFIGURATION_REQUIRED');
				expect(result.detail).toContain('"client-stories" must exist and remain private');
			});

			it('checks private Storage with a server-only secret key and no legacy JWT',async()=>{
				vi.stubEnv('SUPABASE_URL','https://main-storage.example.test');
				vi.stubEnv('SUPABASE_SECRET_KEY','sb_secret_storage-key');
				vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY','');
				const fetcher=vi.fn(async(input:RequestInfo|URL,_init?:RequestInit)=>{
					const bucket=decodeURIComponent(String(input).split('/').at(-1)||'');
					return new Response(JSON.stringify({id:bucket,public:false}),{status:200});
				});
				vi.stubGlobal('fetch',fetcher);

				const result=await checkIntegration('supabase_storage');

				expect(result.status).toBe('CONNECTED');
				expect(JSON.stringify(result)).not.toContain('sb_secret_storage-key');
				expect(fetcher).toHaveBeenCalled();
				for(const [,init] of fetcher.mock.calls){
					const headers=new Headers(init?.headers);
					expect(headers.get('apikey')).toBe('sb_secret_storage-key');
					expect(headers.get('authorization')).toBeNull();
				}
			});
		});
	});

	describe('first-party Aurevia Verify integration',()=>{
		it('confirms the private evidence bucket using a read-only storage check',async()=>{
			vi.stubEnv('AUREVIA_KYC_ENGINE','internal');
			vi.stubEnv('AUREVIA_KYC_ENABLED','true');
			vi.stubEnv('KYC_ENCRYPTION_KEY',Buffer.alloc(32,8).toString('base64'));
			vi.stubEnv('SUPABASE_URL','https://main-project.supabase.co');
			vi.stubEnv('KYC_SUPABASE_URL','https://project.supabase.co');
			vi.stubEnv('KYC_SUPABASE_SECRET_KEY','sb_secret_kyc-key');
			vi.stubEnv('KYC_SUPABASE_SERVICE_ROLE_KEY',serviceRoleJwt);

			const fetcher=vi.fn().mockResolvedValue(new Response(JSON.stringify({id:'kyc-evidence',public:false}),{status:200}));
			vi.stubGlobal('fetch',fetcher);
			const result=await checkIntegration('aurevia_kyc');

			expect(result.name).toBe('Aurevia Verify');
			expect(result.status).toBe('CONNECTED');
			expect(result.detail).toContain('subject to administrator review');
			expect(isIntegrationId('aurevia_kyc')).toBe(true);
			const headers=new Headers(fetcher.mock.calls[0][1]?.headers);
			expect(headers.get('apikey')).toBe('sb_secret_kyc-key');
			expect(headers.get('authorization')).toBe(`Bearer ${serviceRoleJwt}`);
		});

		it('checks KYC storage when it shares the main project and uses the main service-role JWT',async()=>{
			vi.stubEnv('AUREVIA_KYC_ENGINE','internal');
			vi.stubEnv('AUREVIA_KYC_ENABLED','true');
			vi.stubEnv('KYC_ENCRYPTION_KEY',Buffer.alloc(32,8).toString('base64'));
			vi.stubEnv('SUPABASE_URL','https://same-project.supabase.co/rest/v1');
			vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY',serviceRoleJwt);
			vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL','https://same-project.supabase.co');
			vi.stubEnv('KYC_SUPABASE_URL','https://same-project.supabase.co');
			vi.stubEnv('KYC_SUPABASE_SECRET_KEY','sb_secret_kyc-key');
			const fetcher=vi.fn().mockResolvedValue(new Response(JSON.stringify({id:'kyc-evidence',public:false,file_size_limit:15*1024*1024}),{status:200}));
			vi.stubGlobal('fetch',fetcher);

			const result=await checkIntegration('aurevia_kyc');

			expect(result.status).toBe('CONNECTED');
			expect(fetcher).toHaveBeenCalledOnce();
			const headers=new Headers(fetcher.mock.calls[0][1]?.headers);
			expect(headers.get('apikey')).toBe('sb_secret_kyc-key');
			expect(headers.get('authorization')).toBe(`Bearer ${serviceRoleJwt}`);
		});

		it('reports the dedicated KYC storage variables when they are missing',async()=>{
			vi.stubEnv('AUREVIA_KYC_ENGINE','internal');
			vi.stubEnv('AUREVIA_KYC_ENABLED','true');
			vi.stubEnv('KYC_ENCRYPTION_KEY',Buffer.alloc(32,8).toString('base64'));
			vi.stubEnv('KYC_SUPABASE_URL','');
			vi.stubEnv('KYC_SUPABASE_SECRET_KEY','');
			vi.stubEnv('KYC_SUPABASE_SERVICE_ROLE_KEY','');

			const result=await checkIntegration('aurevia_kyc');

			expect(result.status).toBe('NOT_CONFIGURED');
			expect(result.detail).toContain('KYC_SUPABASE_SECRET_KEY');
			expect(result.detail).toContain('KYC_SUPABASE_SERVICE_ROLE_KEY');
		});
	});
});
