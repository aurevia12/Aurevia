import {test,expect,expectNoHorizontalOverflow,loginAs,waitForStartup} from './fixtures';
import {concreteRoutePath,fallbackRoutes,publicRoutes,themes} from './theme-route-inventory';

const viewports=[
	{width:320,height:800},
	{width:360,height:800},
	{width:375,height:812},
	{width:390,height:844},
	{width:393,height:852},
	{width:430,height:932},
	{width:414,height:896},
	{width:768,height:1024},
	{width:1024,height:900},
	{width:1280,height:800},
	{width:1366,height:768},
	{width:1440,height:900},
	{width:1600,height:900},
	{width:1920,height:1080},
];

const appOrigin=process.env.AUREVIA_E2E_APP_URL||'http://127.0.0.1:4310';

function fixture(name:string){
	const value=process.env[`AUREVIA_E2E_${name}`];
	if(!value)throw new Error(`Playwright fixture ${name} is unavailable.`);
	return value;
}

test.describe('public routes and responsive layout',()=>{
	for(const viewport of viewports){
		test(`public routes render without horizontal overflow at ${viewport.width}x${viewport.height}`,async({page})=>{
			test.setTimeout(300_000);
			await page.setViewportSize(viewport);
			for(const theme of themes){
				await page.context().addCookies([{name:'aurevia-anonymous-theme',value:theme,url:appOrigin}]);
				for(const route of publicRoutes){
					await test.step(`${route} in ${theme}`,async()=>{
						const path=concreteRoutePath(route);
						const response=await page.goto(path);
						expect(response?.status(),route).toBe(200);
						await expect(page.locator('html'),`${route} (${theme})`).toHaveAttribute('data-theme-name',theme);
						await expect(page.locator('h1:visible').first(),route).toBeVisible();
						if(route==='/admin/login')await expect(page.locator('.admin-login-card')).toBeVisible();
						if(route==='/support')await expect(page.getByRole('heading',{name:'Nova AI',exact:true})).toBeVisible();
						if(route==='/register'){
							await expect(page.getByRole('heading',{name:viewport.width<=680?'Create your Aurevia account':'Welcome to Aurevia Exchange.'})).toBeVisible();
							await expect(page.getByRole('textbox',{name:'First name'})).toBeVisible();
						}
						await expectNoHorizontalOverflow(page);
					});
				}
				for(const route of fallbackRoutes){
					await test.step(`${route} fallback in ${theme}`,async()=>{
						const response=await page.goto(route);
						expect(response?.status(),route).toBe(404);
						await expect(page.locator('html'),`${route} (${theme})`).toHaveAttribute('data-theme-name',theme);
						await expect(page.getByRole('heading',{name:'404'})).toBeVisible();
						await expectNoHorizontalOverflow(page);
					});
				}
			}
		});
	}
});

test('zoom remains available for regular pages and admin',async({page})=>{
	await page.goto('/markets');
	const regularViewport=await page.locator('meta[name="viewport"]').getAttribute('content');
	expect(regularViewport).toContain('maximum-scale=5');
	expect(regularViewport).toContain('user-scalable=yes');
	const regularZoomPrevented=await page.evaluate(()=>{
		const event=new KeyboardEvent('keydown',{key:'-',ctrlKey:true,cancelable:true});
		document.dispatchEvent(event);
		return event.defaultPrevented;
	});
	expect(regularZoomPrevented).toBe(false);

	await page.goto('/admin/login');
	const adminViewport=await page.locator('meta[name="viewport"]').getAttribute('content');
	expect(adminViewport).toContain('width=device-width');
	expect(adminViewport).toContain('maximum-scale=5');
	expect(adminViewport).toContain('user-scalable=yes');
	const adminZoomAvailable=await page.evaluate(()=>{
		const event=new KeyboardEvent('keydown',{key:'-',ctrlKey:true,cancelable:true});
		document.dispatchEvent(event);
		return event.defaultPrevented;
	});
	expect(adminZoomAvailable).toBe(false);
});

test('Lucide icons use dimensional styling in both site themes',async({page})=>{
	for(const theme of themes){
		await page.context().addCookies([{name:'aurevia-anonymous-theme',value:theme,url:appOrigin}]);
		await page.goto('/markets');
		await expect(page.locator('html')).toHaveAttribute('data-theme-name',theme);
		const icon=page.locator('svg.lucide:visible').first();
		await expect(icon).toBeVisible();
		const style=await icon.evaluate(element=>{
			const computed=getComputedStyle(element);
			return {filter:computed.filter,transform:computed.transform};
		});
		expect((style.filter.match(/drop-shadow\(/g)||[]).length).toBeGreaterThanOrEqual(4);
		expect(style.transform).toMatch(/^matrix3d\(/);
	}
});

test('education page heading fits mobile screens without zooming out',async({page})=>{
	await page.setViewportSize({width:320,height:800});
	await page.goto('/education');
	await expect(page.getByRole('heading',{name:'Education',level:1})).toBeVisible();
	await expect(page.getByRole('heading',{name:'Start with the building blocks.',level:2})).toBeVisible();
	await expectNoHorizontalOverflow(page);
});

test('homepage keeps Stories in navigation and off the landing content',async({page})=>{
	for(const width of [320,375,414]){
		await page.setViewportSize({width,height:844});
		await page.goto('/');
		await expect(page.locator('.stories-section')).toHaveCount(0);
		await expectNoHorizontalOverflow(page);
	}
	await loginAs(page,process.env.AUREVIA_E2E_USER_EMAIL!,process.env.AUREVIA_E2E_USER_PASSWORD!);
	const moreButton=page.getByRole('navigation',{name:'Primary account navigation'}).getByRole('button',{name:'More navigation'});
	const hitTest=await moreButton.evaluate(button=>{
		const bounds=button.getBoundingClientRect();
		const hit=document.elementFromPoint(bounds.left+bounds.width/2,bounds.top+bounds.height/2);
		const chat=document.querySelector('.floating-support')?.getBoundingClientRect();
		return {hitByChat:Boolean(hit?.closest('.floating-support')),more:{left:bounds.left,right:bounds.right,top:bounds.top,bottom:bounds.bottom},chat:chat?{left:chat.left,right:chat.right,top:chat.top,bottom:chat.bottom}:null};
	});
	expect(hitTest.hitByChat,JSON.stringify(hitTest)).toBe(false);
	await moreButton.click();
	await expect(page.getByRole('dialog',{name:'More'}).getByRole('link',{name:'Stories',exact:true})).toHaveAttribute('href','/stories');
});

test.describe('mocked testimonial API response',()=>{
test.use({serviceWorkers:'block'});
test('client stories page highlights aggregate testimonial views',async({page})=>{
	await page.goto('/client-stories');
	const aggregate=page.locator('.client-story-verified-views--featured');
	await expect(aggregate).toBeVisible();
	await expect(aggregate).not.toContainText('60K+');
	await expect(aggregate).toContainText('tracked views across all client testimonials');
});

test('homepage testimonial profile stays visible when its portrait is unavailable',async({page})=>{
	await page.route('**/api/client-stories',route=>route.fulfill({
		status:200,
		contentType:'application/json',
		body:JSON.stringify([{id:'home-testimonial',displayName:'Sam Example',country:'Canada',cityOrRegion:'Toronto',title:'A clear account view',quote:'I can review my account in one place.',imageUrl:'data:image/png;base64,AA==',rating:5}]),
	}));
	await page.goto('/');
	await waitForStartup(page);
	const profile=page.locator('.client-testimonial-card').filter({hasText:'Sam Example'});
	await expect(profile).toBeVisible();
	await expect(profile.getByText('I can review my account in one place.')).toBeVisible();
	await profile.scrollIntoViewIfNeeded();
	await expect(profile.locator('.client-testimonial-monogram')).toHaveText('S');
});
});

test('public navigation is balanced in the desktop header and remains accessible on tablet and mobile',async({page})=>{
	await page.setViewportSize({width:1440,height:900});
	await page.goto('/');
	await waitForStartup(page);
	await page.evaluate(()=>{
		window.history.replaceState(null,'','/#platform');
		window.dispatchEvent(new HashChangeEvent('hashchange'));
	});
	const websiteNavigation=page.getByRole('navigation',{name:'Website navigation'});
	await expect(websiteNavigation).toBeVisible();
	for(const label of ['Platform','Markets','How it works','Education','Support','Sign in','Create an account']){
		await expect(websiteNavigation.getByRole('link',{name:label})).toBeVisible();
	}
	await expect(websiteNavigation.getByRole('link',{name:'Platform'})).toHaveAttribute('aria-current','location');
	await expect(page.getByRole('button',{name:'Open navigation'})).toBeHidden();
	await expectNoHorizontalOverflow(page);

	await page.setViewportSize({width:1024,height:768});
	await expect(websiteNavigation).toBeHidden();
	const menuButton=page.getByRole('button',{name:'Open navigation'});
	await expect(menuButton).toBeVisible();
	await menuButton.click();
	const primaryNavigation=page.getByRole('navigation',{name:'Primary navigation'});
	await expect(primaryNavigation).toBeVisible();
	await page.keyboard.press('Escape');
	await expect(primaryNavigation).toBeHidden();

	await page.setViewportSize({width:390,height:844});
	await page.goto('/');
	await waitForStartup(page);
	await expect(websiteNavigation).toBeHidden();
	await expect(page.getByRole('button',{name:'Open navigation'})).toBeVisible();
	await expectNoHorizontalOverflow(page);
});

test('mobile visitors can open accounts and sign in without using support chat',async({page})=>{
	await page.setViewportSize({width:390,height:844});
	await page.goto('/');
	await waitForStartup(page);
	const heroActions=page.locator('.home-hero-actions');
	await expect(heroActions.getByRole('link',{name:/Open account|Create account/})).toBeVisible();
	await expect(heroActions.getByRole('link',{name:'Sign in'})).toHaveAttribute('href','/login');

	await page.getByRole('button',{name:'Open navigation'}).click();
	const navigation=page.getByRole('navigation',{name:'Primary navigation'});
	await expect(navigation.getByRole('link',{name:'Sign in'})).toBeVisible();
	await expect(navigation.getByRole('link',{name:/Create an account/})).toBeVisible();
});

test('homepage scroll reveals fail open when the observer never reports intersections',async({page})=>{
	await page.addInitScript(()=>{
		Object.defineProperty(window,'IntersectionObserver',{configurable:true,value:class{
			constructor(_callback:IntersectionObserverCallback){}
			observe(_target:Element){}
			unobserve(_target:Element){}
			disconnect(){}
			takeRecords():IntersectionObserverEntry[]{return []}
		}});
	});
	await page.goto('/');
	const home=page.locator('.home-root');
	await expect(home).toBeVisible();
	await expect(home.getByRole('heading').first()).toBeVisible();
	await page.waitForTimeout(1400);
	const unrevealed=await home.locator(':scope > :is(.home-section,.experience-section,.preview-section,.education-section,.home-cta)').evaluateAll(sections=>sections.filter(section=>getComputedStyle(section).opacity==='0').length);
	expect(unrevealed).toBe(0);
});

test('homepage remains visible when intersection observation setup fails',async({page})=>{
	await page.addInitScript(()=>{
		Object.defineProperty(window,'IntersectionObserver',{configurable:true,value:class{
			constructor(_callback:IntersectionObserverCallback){}
			observe(target:Element){if(target.parentElement?.classList.contains('home-root'))throw new Error('Intersection observation unavailable');}
			unobserve(_target:Element){}
			disconnect(){}
			takeRecords():IntersectionObserverEntry[]{return []}
		}});
	});
	await page.goto('/');
	const home=page.locator('.home-root');
	await expect(home).toBeVisible();
	await expect(home.locator('.home-hero h1')).toBeVisible();
	await expect(home.locator('#platform')).toBeVisible();
	await expect(home).not.toHaveClass(/home-motion-ready/);
});

test('homepage stays rendered after repeated mobile and desktop refreshes',async({browser})=>{
	for(const viewport of [{width:390,height:844},{width:1365,height:900}]){
		const context=await browser.newContext({viewport});
		try{
			const page=await context.newPage();
			for(let refresh=0;refresh<3;refresh++){
				const response=refresh===0?await page.goto('/'):await page.reload();
				expect(response?.status()).toBe(200);
				const visibleHomes=page.locator('.home-root:visible');
				await expect(visibleHomes).toHaveCount(1);
				const home=visibleHomes.first();
				await expect(home).toBeVisible();
				await expect(home.locator('.home-hero h1').first()).toBeVisible();
				await expect(home.locator('#platform')).toBeVisible();
				const visibleFooters=page.locator('.home-footer:visible');
				await expect(visibleFooters).toHaveCount(1);
			}
		}finally{
			await context.close();
		}
	}
});

test('homepage renders for signed-out and signed-in visitors on desktop and mobile',async({browser})=>{
	test.setTimeout(300_000);
	for(const authenticated of [false,true]){
		for(const viewport of [{width:1440,height:900},{width:390,height:844}]){
			const context=await browser.newContext({viewport,reducedMotion:'no-preference'});
			try{
				const page=await context.newPage();
				if(authenticated){
					await loginAs(page,fixture('USER_EMAIL'),fixture('USER_PASSWORD'));
					if(viewport.width===1440){
						const protectedResponse=await page.reload({waitUntil:'domcontentloaded'});
						if(!protectedResponse)throw new Error('Authenticated protected-route navigation returned no response.');
						expect(protectedResponse.status()).toBe(200);
						const responseStartMs=protectedResponse.request().timing().responseStart;
						console.info(`[auth-e2e] Authenticated protected-route response start: ${Math.round(responseStartMs)}ms`);
						expect(responseStartMs).toBeGreaterThanOrEqual(0);
						expect(responseStartMs).toBeLessThan(5_000);
					}
				}
				const response=await page.goto('/');
				expect(response?.status()).toBe(200);
				const serverHtml=await response?.text();
				expect(serverHtml).not.toMatch(/class="aurevia-route-template"[^>]*opacity:0/);
				await expect(page.locator('.home-hero h1').first()).toBeVisible();
				await expectNoHorizontalOverflow(page);
			}finally{
				await context.close();
			}
		}
	}
});

test('homepage does not wait for a slow client session lookup',async({page})=>{
	let sessionLookupResolved=false;
	await page.route('**/api/auth/session',async route=>{
		await new Promise(resolve=>setTimeout(resolve,1_500));
		const response=await route.fetch();
		sessionLookupResolved=true;
		await route.fulfill({response});
	});

	const response=await page.goto('/');
	expect(response?.status()).toBe(200);
	await expect(page.locator('.home-hero h1').first()).toBeVisible();
	expect(sessionLookupResolved).toBe(false);
	await expect.poll(()=>sessionLookupResolved).toBe(true);
	await expect(page.locator('.home-root')).toBeVisible();
});

test('homepage remains visible if the optional intro state gets stuck',async({page})=>{
	await page.setViewportSize({width:390,height:844});
	await page.goto('/');
	await waitForStartup(page);
	await page.evaluate(()=>{document.documentElement.dataset.aureviaIntroPending='true'});
	await expect(page.locator('.home-hero h1').first()).toBeVisible();
	await expect(page.locator('.home-root')).toBeVisible();
});

test('a stalled replay intro automatically reveals the homepage',async({page})=>{
	await page.clock.install();
	await page.goto('/');
	await expect(page.locator('.home-hero h1').first()).toBeVisible();
	await page.locator('.exchange-intro-replay').click();
	const intro=page.getByRole('dialog',{name:'Aurevia Exchange introduction'});
	await expect(intro).toBeVisible();
	const video=page.locator('.exchange-intro-video');
	await expect(video).toBeVisible();
	await video.evaluate(element=>(element as HTMLVideoElement).pause());
	await page.clock.fastForward(15_500);
	await expect(intro).toHaveCount(0);
	await expect(page.locator('.home-hero h1').first()).toBeVisible();
});

test.describe('service worker offline support',()=>{
test.use({serviceWorkers:'allow'});
test('registers the service worker when the first visit is the sign-in page',async({page})=>{
	await page.goto('/login');
	await expect.poll(()=>page.evaluate(async()=>Boolean((await navigator.serviceWorker.getRegistration('/'))?.active))).toBe(true);
	await expect(page.getByRole('dialog',{name:'Install Aurevia App'})).toBeVisible();
});

test('PWA metadata is valid and an offline navigation displays a clear fallback',async({page})=>{
	const fatalErrors:string[]=[];
	page.on('pageerror',error=>fatalErrors.push(error.message));
	page.on('console',message=>{
		if(message.type()==='error'&&/Content Security Policy|Refused to/.test(message.text()))fatalErrors.push(message.text());
	});
	const manifestResponse=await page.request.get('/manifest.webmanifest');
	expect(manifestResponse.ok()).toBe(true);
	const manifest=await manifestResponse.json();
	expect(manifest).toMatchObject({
		name:'Aurevia Exchange',
		short_name:'Aurevia',
		start_url:'/',
		display:'standalone',
		theme_color:'#07110D',
	});
	expect(manifest.icons).toContainEqual(expect.objectContaining({src:'/icons/icon-192.png',sizes:'192x192',purpose:'any'}));
	expect(manifest.icons).toContainEqual(expect.objectContaining({src:'/icons/icon-maskable-512.png',sizes:'512x512',purpose:'maskable'}));
	for(const icon of manifest.icons){
		const iconResponse=await page.request.get(icon.src);
		expect(iconResponse.ok()).toBe(true);
		expect(iconResponse.headers()['content-type']).toContain('image/png');
	}
	const appleTouchIcon=await page.request.get('/icons/apple-touch-icon.png');
	expect(appleTouchIcon.ok()).toBe(true);
	expect(appleTouchIcon.headers()['content-type']).toContain('image/png');
	const offlineResponse=await page.request.get('/offline.html');
	expect(offlineResponse.ok()).toBe(true);

	for(const viewport of [{width:390,height:844},{width:412,height:915},{width:1365,height:900}]){
		await page.setViewportSize(viewport);
		await page.goto('/');
		await expect(page.locator('.home-hero h1').first()).toBeVisible();
		await expectNoHorizontalOverflow(page);
		if(viewport.width===390){
			await expect(page.locator('head link[rel="apple-touch-icon"]')).toHaveAttribute('href','/icons/apple-touch-icon.png');
		}
	}
	await page.evaluate(()=>navigator.serviceWorker.ready);
	await expect.poll(()=>page.evaluate(()=>Boolean(navigator.serviceWorker.controller))).toBe(true);
	await page.context().setOffline(true);
	await page.goto('/dashboard');
	await expect(page.getByRole('heading',{name:'You’re offline'})).toBeVisible();
	await expect(page.getByText('Live prices, balances, transactions, and account details are not available offline.')).toBeVisible();
	expect(fatalErrors).toEqual([]);
});
});

test('install guidance covers iOS, Android, macOS Safari, and desktop Chromium',async({browser})=>{
	const userAgents=[
		{userAgent:'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1',viewport:{width:390,height:844},heading:'Add Aurevia to your Home Screen',instruction:'In your browser’s Share menu, choose “Add to Home Screen”, then confirm.'},
		{userAgent:'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Mobile Safari/537.36',viewport:{width:390,height:844},heading:'Install Aurevia App',instruction:'Install Aurevia for a standalone app experience on this device.'},
		{userAgent:'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15',viewport:{width:1440,height:900},heading:'Install Aurevia App',instruction:'In supported macOS Safari versions, choose File > Add to Dock.'},
		{userAgent:'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36',viewport:{width:1365,height:900},heading:'Install Aurevia App',instruction:'In Chrome or Edge, choose the install icon in the address bar'},
	];
	for(const device of userAgents){
		const context=await browser.newContext({userAgent:device.userAgent,viewport:device.viewport});
		try{
			const page=await context.newPage();
			await page.goto('/');
			const installDialog=page.getByRole('dialog',{name:'Install Aurevia App'});
			await expect(installDialog.getByText(device.heading)).toBeVisible();
			await expect(installDialog.getByText(device.instruction)).toBeVisible();
			if(device.userAgent.includes('Android')){
				await installDialog.getByRole('button',{name:'How to install'}).click();
				await expect(installDialog).toContainText('Open your browser menu');
			}
		}finally{await context.close()}
	}
});

test('PWA update button activates the waiting service worker',async({page})=>{
	await page.addInitScript(()=>{
		const messages:string[]=[];
		Object.defineProperty(window,'__aureviaUpdateMessages',{configurable:true,value:messages});
		const waiting={postMessage:(message:{type:string})=>messages.push(message.type)};
		const registration={
			waiting,
			installing:null,
			active:{postMessage:()=>{}},
			addEventListener:()=>{},
			removeEventListener:()=>{},
			update:async()=>{},
		};
		Object.defineProperty(navigator,'serviceWorker',{configurable:true,value:{
			controller:{},
			ready:Promise.resolve(registration),
			register:async()=>registration,
			addEventListener:()=>{},
			removeEventListener:()=>{},
		}});
	});
	await page.goto('/');
	const banner=page.locator('.pwa-update-banner');
	await expect(banner).toBeVisible();
	const updateButton=banner.getByRole('button',{name:'Update now'});
	await expect(updateButton).toBeVisible();
	await updateButton.click();
	await expect.poll(()=>page.evaluate(()=>Reflect.get(window,'__aureviaUpdateMessages'))).toEqual(['AUREVIA_SKIP_WAITING']);
});

test('slow page navigation keeps the current page usable with the standard loading indicator',async({page})=>{
	await page.setViewportSize({width:1280,height:900});
	await page.goto('/');
	await page.route('**/login**',async route=>{
		await new Promise(resolve=>setTimeout(resolve,900));
		await route.continue();
	});

	await page.locator('.home-hero-actions a[href="/login"]').click();
	const loader=page.locator('.page-transition-loader');
	await expect(loader).toBeVisible();
	await expect(loader.getByRole('status',{name:'Loading the next page'})).toBeVisible();
	await expect(page.locator('.home-hero h1').first()).toBeVisible();
	await expect(page.locator('.scene-content > div').first()).not.toHaveJSProperty('inert',true);
	await page.waitForURL(/\/login$/);
	await expect(loader).toHaveCount(0);
});

test('homepage hero actions remain usable with reduced motion',async({browser,page})=>{
	await page.setViewportSize({width:1280,height:900});
	await page.goto('/');
	await expect(page.locator('.home-hero').locator('h1').first()).toBeVisible();
	await expect(page.locator('.home-hero-actions a[href="/register"]')).toBeVisible();
	await expect(page.locator('.home-hero-actions a[href="/login"]')).toBeVisible();
	await expectNoHorizontalOverflow(page);
	await expect(page.locator('.market-depth-fallback')).toBeVisible();

	const nextSession=await browser.newContext({viewport:{width:1280,height:900},reducedMotion:'reduce'});
	try{
		const nextPage=await nextSession.newPage();
		await nextPage.goto('/');
		await waitForStartup(nextPage);
		await expect(nextPage.locator('.home-hero').locator('h1').first()).toBeVisible();
		await expect(nextPage.locator('.home-hero-actions a[href="/register"]')).toBeVisible();
		await expect(nextPage.locator('.market-depth-fallback')).toBeVisible();
		await expect(nextPage.locator('.market-depth-canvas')).toHaveCount(0);
		await expectNoHorizontalOverflow(nextPage);
	}finally{await nextSession.close();}
});

test('homepage uses a static 3D fallback on narrow mobile screens',async({page})=>{
	await page.setViewportSize({width:320,height:800});
	await page.goto('/');
	await expect(page.locator('.market-depth-fallback')).toBeVisible();
	await expect(page.locator('.market-depth-canvas')).toHaveCount(0);
	await expectNoHorizontalOverflow(page);
});

test('terms and privacy policies remain readable to signed-out visitors',async({page})=>{
	await page.goto('/terms');
	await expect(page.getByRole('heading',{name:'Aurevia Policies & Conditions'})).toBeVisible();
	await expect(page.locator('.policy-consent-dialog')).toBeHidden();
	await page.goto('/policies');
	await expect(page.getByRole('heading',{name:'Aurevia Policies & Conditions'})).toBeVisible();
	await expect(page.getByRole('heading',{name:'3. S2 simulated trading conditions'})).toBeVisible();
	await expect(page.getByRole('heading',{name:'18. Policy updates and acceptance'})).toBeVisible();
	await expect(page.locator('.policy-consent-dialog')).toBeHidden();
	await page.goto('/privacy');
	await expect(page.getByRole('heading',{name:'Privacy overview'})).toBeVisible();
	await expect(page.locator('.policy-consent-dialog')).toBeHidden();
});

test('market ticker loops provider quotes and Aurevia logos navigate home on desktop and mobile',async({browser})=>{
	for(const viewport of [{width:1440,height:900,reducedMotion:'no-preference' as const},{width:390,height:844,reducedMotion:'reduce' as const}]){
		const context=await browser.newContext({viewport:{width:viewport.width,height:viewport.height},reducedMotion:viewport.reducedMotion});
		try{
			const page=await context.newPage();
			await page.addInitScript(()=>sessionStorage.setItem('aurevia-startup-complete','1'));
			await page.route('**/api/live-markets?*',route=>{
				if(new URL(route.request().url()).pathname!=='/api/live-markets')return route.continue();
				const updatedAt=new Date().toISOString();
				return route.fulfill({
					status:200,
					contentType:'application/json',
					body:JSON.stringify({
						marketDataStatus:'LIVE',
						quotes:[
							{asset:{id:'BTC',ticker:'BTC-USD',name:'Bitcoin USD',type:'CRYPTO',currency:'USD'},price:68420,changePercent:1.25,changeKnown:true,updatedAt,isStale:false,source:'Binance'},
							{asset:{id:'AAPL',ticker:'AAPL',name:'Apple Inc.',type:'STOCK',currency:'USD'},price:214.37,changePercent:-0.42,changeKnown:true,updatedAt,isStale:false,source:'Yahoo Finance'},
						],
					}),
				});
			});
			await page.goto('/login');
			await waitForStartup(page);
			const authLogo=page.locator('.auth-brand');
			await expect(authLogo).toHaveAttribute('aria-label','Aurevia home');
			await expect(authLogo).toHaveAttribute('href','/');
			await authLogo.click();
			await expect(page).toHaveURL('/');
			const homeLogo=page.locator('.home-brand-lockup');
			await expect(homeLogo).toHaveAttribute('href','/');
			await expect(homeLogo).toHaveAttribute('aria-label','Aurevia home');

			await loginAs(page,process.env.AUREVIA_E2E_USER_EMAIL!,process.env.AUREVIA_E2E_USER_PASSWORD!);
			await page.goto('/dashboard');
			await waitForStartup(page);
			const ticker=page.getByRole('complementary',{name:'Market updates'});
			await expect(ticker).toHaveAttribute('data-market-status','ready');
			const firstSet=ticker.locator('.global-market-ticker-set').first();
			await expect(firstSet.locator('.global-market-update').first()).toContainText('BTC');
			await expect(firstSet.locator('.global-market-update').nth(1)).toContainText('-0.42%');
			await expect(ticker.locator('.global-market-ticker-set')).toHaveCount(2);
			await expect(ticker.locator('.global-market-ticker-set').nth(1)).toHaveAttribute('aria-hidden','true');
			await expect.poll(()=>firstSet.evaluate(element=>{
				const viewport=element.closest('.global-market-ticker-window');
				return !!viewport&&element.scrollWidth>=viewport.clientWidth;
			})).toBe(true);

			if(viewport.reducedMotion==='reduce'){
				await expect(ticker.locator('.global-market-ticker-track')).toHaveCSS('animation-name','none');
				await expect(ticker.locator('.global-market-ticker-window')).toHaveCSS('overflow-x','auto');
			}else{
				const track=ticker.locator('.global-market-ticker-track');
				await expect(track).toHaveCSS('animation-name','global-market-scroll');
				const start=await track.evaluate(element=>Number(element.getAnimations()[0]?.currentTime||0));
				await page.waitForTimeout(500);
				const end=await track.evaluate(element=>Number(element.getAnimations()[0]?.currentTime||0));
				expect(end).toBeGreaterThan(start);
				await ticker.hover();
				await expect.poll(()=>track.evaluate(element=>getComputedStyle(element).animationPlayState)).toBe('paused');
			}

			await page.evaluate(()=>window.dispatchEvent(new Event('offline')));
			await expect(ticker).toHaveAttribute('data-market-status','connection-error');
			await expect(firstSet.locator('.global-market-ticker-group').first().locator('.global-market-update.is-stale')).toHaveCount(2);

			const headerLogo=page.locator('.site-nav-user-shell .brand');
			await expect(headerLogo).toHaveAttribute('aria-label','Aurevia home');
			await headerLogo.click();
			await expect(page).toHaveURL('/');
			await expect(homeLogo).toHaveAttribute('href','/');
			await expect(homeLogo).toHaveAttribute('aria-label','Aurevia home');
		}finally{
			await context.close();
		}
	}
});

test.describe('mocked homepage market APIs',()=>{
test.use({serviceWorkers:'block'});
test('homepage does not substitute DEMO prices when live providers are unavailable',async({page})=>{
	await page.route('**/api/live-markets?*',async route=>{
		await new Promise(resolve=>setTimeout(resolve,6_000));
		try{
			await route.fulfill({
				status:200,
				contentType:'application/json',
				body:JSON.stringify({quotes:[{asset:{id:'BTC',ticker:'BTC-USD',name:'Bitcoin USD',type:'CRYPTO',currency:'USD'},error:'No provider quote'}],marketDataStatus:'UNAVAILABLE'}),
			});
		}catch{/* the page should have timed out and used its demo fallback */}
	});
	await page.route('**/api/live-markets/BTC?timeframe=1m',route=>route.fulfill({
		status:503,
		contentType:'application/json',
		body:JSON.stringify({error:'Provider history unavailable',source:'Unavailable',candles:[]}),
	}));
	await page.route('**/api/market',route=>route.fulfill({
		status:200,
		contentType:'application/json',
		body:JSON.stringify([{
			symbol:'BTC/USD',baseAsset:'BTC',quoteAsset:'USD',name:'Bitcoin / USD',price:'92500',
			dataMode:'SIMULATED',lastUpdatedAt:new Date().toISOString(),
		}]),
	}));
	await page.goto('/');
	await expect(page.locator('.market-time .live-pill')).toHaveText('UNAVAILABLE');
	await expect(page.locator('.market-stage-price')).toContainText('Unavailable');
	await expect(page.locator('.market-stage-price')).not.toContainText('92,500.00');
	await expect(page.locator('.market-stage-price')).not.toContainText('Simulated DEMO price');
	await expect(page.locator('.market-chart-empty')).toContainText('Provider history unavailable');
});

test('homepage can show provider history without inventing a DEMO reference price',async({page})=>{
	await page.route('**/api/live-markets?*',route=>route.fulfill({
		status:200,
		contentType:'application/json',
		body:JSON.stringify({quotes:[{asset:{id:'BTC',ticker:'BTC-USD',name:'Bitcoin USD',type:'CRYPTO',currency:'USD'},error:'No provider quote'}],marketDataStatus:'UNAVAILABLE'}),
	}));
	await page.route('**/api/market',route=>route.fulfill({
		status:200,
		contentType:'application/json',
		body:JSON.stringify([{
			symbol:'BTC/USD',baseAsset:'BTC',quoteAsset:'USD',name:'Bitcoin / USD',price:'92500',
			dataMode:'SIMULATED',lastUpdatedAt:new Date().toISOString(),
		}]),
	}));
	await page.route('**/api/live-markets/BTC?timeframe=1m',route=>route.fulfill({
		status:200,
		contentType:'application/json',
		body:JSON.stringify({
			source:'Twelve Data',
			interval:'1m',
			candles:[
				{time:Math.floor(Date.now()/1000)-120,open:90_000,high:90_100,low:89_900,close:90_050,volume:10},
				{time:Math.floor(Date.now()/1000)-60,open:90_050,high:90_200,low:90_000,close:90_150,volume:12},
			],
		}),
	}));

	await page.goto('/');
	await expect(page.locator('.market-time .live-pill')).toHaveText('UNAVAILABLE');
	await expect(page.locator('.market-stage-price')).toContainText('Unavailable');
	await expect(page.locator('.market-stage-price')).not.toContainText('92,500.00');
	await expect(page.locator('.market-chart-source-note')).not.toContainText('DEMO');
	await expect(page.locator('.market-chart-source-note')).toContainText('historical candles from Twelve Data');
	await expect(page.locator('.live-chart-data-status')).toContainText('Twelve Data');
	await expect(page.locator('.market-chart-empty')).toHaveCount(0);
});
});

test('homepage clearly labels stock and crypto trading modes',async({page})=>{
	await page.goto('/');
	await waitForStartup(page);
	const stocks=page.locator('.asset-item').filter({hasText:'Stock trading'}).first();
	await expect(stocks).toContainText('DEMO');
	await expect(stocks).toContainText('NVDA');
	await expect(stocks).toContainText('wallet-funded S2 execution inside Aurevia');
	const crypto=page.locator('.asset-item').filter({hasText:'Crypto trading'}).first();
	await expect(crypto).toContainText('BTC/USD');
	await expect(crypto).toContainText('ETH/USD');
	await expect(crypto).toContainText('wallet-funded S2 execution inside Aurevia');
});

test.describe('theme preference across navigation and devices',()=>{
test.use({serviceWorkers:'block'});
test('site theme preference switches globally and persists across navigation and devices',async({browser,page})=>{
	await page.setViewportSize({width:390,height:844});
	await loginAs(page,fixture('USER_EMAIL'),fixture('USER_PASSWORD'));
	await page.goto('/about-me');
	const ticker=page.locator('.site-nav-user-shell .global-market-ticker');
	await expect(ticker).toBeVisible();
	const tickerLayout=await page.evaluate(()=>{
		const tickerElement=document.querySelector('.site-nav-user-shell .global-market-ticker');
		const header=document.querySelector('.site-nav-user-shell');
		const dock=document.querySelector('.user-bottom-navigation');
		if(!tickerElement||!header||!dock)return null;
		return{
			tickerBottom:tickerElement.getBoundingClientRect().bottom,
			headerBottom:header.getBoundingClientRect().bottom,
			dockTop:dock.getBoundingClientRect().top,
		};
	});
	if(!tickerLayout)throw new Error('Expected the user header, market ticker, and bottom dock to be present');
	expect(tickerLayout.tickerBottom).toBeLessThanOrEqual(tickerLayout.headerBottom);
	expect(tickerLayout.tickerBottom).toBeLessThan(tickerLayout.dockTop);
	await page.getByRole('button',{name:'More navigation'}).click();
	const themeToggle=page.locator('#user-more-menu').getByRole('button',{name:'Premium Dashboard'});
	await themeToggle.click();
	await expect(page.locator('html')).toHaveAttribute('data-theme-name','premium-dashboard');
	await expect.poll(()=>page.locator('html').evaluate(element=>(element as HTMLElement).style.backgroundColor)).toBe('rgb(247, 248, 245)');
	await expect(page.locator('body')).toHaveCSS('background-color','rgb(247, 248, 245)');
	await page.goto('/dashboard');
	await expect(page.locator('html')).toHaveAttribute('data-theme-name','premium-dashboard');
	const secondDevice=await browser.newContext({viewport:{width:390,height:844}});
	try{
		const secondPage=await secondDevice.newPage();
		await loginAs(secondPage,fixture('USER_EMAIL'),fixture('USER_PASSWORD'));
		await secondPage.goto('/about-me');
		await expect(secondPage.locator('html')).toHaveAttribute('data-theme-name','premium-dashboard');
		await secondPage.getByRole('button',{name:'Forest Green'}).click();
		await expect(secondPage.locator('html')).toHaveAttribute('data-theme-name','forest-green');
		await expect.poll(()=>secondPage.locator('html').evaluate(element=>(element as HTMLElement).style.backgroundColor)).toBe('rgb(7, 17, 13)');
	}finally{await secondDevice.close();}
});
});

test('authenticated dashboard logo returns to Home without a URL parsing error',async({page})=>{
	const pageErrors:string[]=[];
	page.on('pageerror',error=>pageErrors.push(error.message));
	await loginAs(page,fixture('USER_EMAIL'),fixture('USER_PASSWORD'));
	await waitForStartup(page);
	await page.locator('.dashboard-sidebar-brand').click();
	await expect(page).toHaveURL(/\/$/);
	await waitForStartup(page);
	await expect(page.locator('.home-root')).toBeVisible();
	expect(pageErrors.filter(message=>message.includes('string did not match the expected pattern'))).toEqual([]);
});

test('public disclosures explain S2 and internal wallet records',async({page})=>{
	await page.goto('/policies');
	await expect(page.getByText(/S2 describes activity modeled and recorded inside Aurevia/)).toBeVisible();
	await expect(page.getByText(/An S2 order or fill is not an externally executed or settled transaction/)).toBeVisible();
	await page.goto('/risk-disclosure');
	await expect(page.getByText(/REAL-mode orders use Aurevia's internal S2 execution and wallet ledger/)).toBeVisible();
	await expect(page.getByText(/They do not represent money held in custody or confirmation that an external payment occurred/)).toBeVisible();
	await page.goto('/privacy');
	await expect(page.getByText(/private object-storage bucket/)).toBeVisible();
	await expect(page.locator('.info-note')).toContainText('short-lived links');
});
