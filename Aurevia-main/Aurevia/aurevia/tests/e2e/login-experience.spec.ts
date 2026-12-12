import {expect,test} from '@playwright/test';

test('sign-in experience remains responsive and exposes the existing account controls',async({page})=>{
	await page.emulateMedia({reducedMotion:'reduce'});
	await page.goto('/login');
	const card=page.locator('.auth-signin-card');
	await expect(card.getByRole('heading',{name:'Welcome back'})).toBeVisible();
	await expect(page.getByRole('dialog',{name:'Install Aurevia App'})).toHaveCount(0);
	await expect(card.getByLabel('Email address')).toBeVisible();
	await expect(card.getByLabel('Password',{exact:true})).toBeVisible();
	await expect(card.getByRole('checkbox',{name:'Remember my email on this device'})).toBeVisible();
	await expect(card).toContainText('restored across browser restarts');
	await expect(page.getByRole('link',{name:'Aurevia EXCHANGE',exact:true}).first()).toHaveAttribute('href','/');
	await expect(card.getByRole('link',{name:'Forgot password?'})).toHaveAttribute('href','/forgot-password');
	await expect(card.getByRole('link',{name:'Create an account'})).toHaveAttribute('href','/register');

	for(const width of [320,360,375,390,412,430,768,1024,1280,1440,1920]){
		await page.setViewportSize({width,height:width<600?844:900});
		expect(await page.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth),`horizontal overflow at ${width}px`).toBe(true);
		await expect(card.getByLabel('Password',{exact:true})).toBeVisible();
		const cardBounds=await card.boundingBox();
		const submitBounds=await card.getByRole('button',{name:'Sign in'}).boundingBox();
		expect(cardBounds,`sign-in card is rendered at ${width}px`).not.toBeNull();
		expect(submitBounds,`sign-in button is rendered at ${width}px`).not.toBeNull();
		if(cardBounds&&submitBounds){
			expect(cardBounds.x,`sign-in card is clipped at ${width}px`).toBeGreaterThanOrEqual(0);
			expect(cardBounds.x+cardBounds.width,`sign-in card is clipped at ${width}px`).toBeLessThanOrEqual(width);
			expect(submitBounds.x,`sign-in button is clipped at ${width}px`).toBeGreaterThanOrEqual(cardBounds.x);
			expect(submitBounds.x+submitBounds.width,`sign-in button is clipped at ${width}px`).toBeLessThanOrEqual(cardBounds.x+cardBounds.width);
		}
	}
	await page.getByRole('link',{name:'Aurevia EXCHANGE',exact:true}).first().click();
	await expect(page).toHaveURL('/');
});

test('successful sign-in submits once and navigates to its callback destination once',async({page})=>{
	const userEmail=process.env.AUREVIA_E2E_USER_EMAIL;
	const userPassword=process.env.AUREVIA_E2E_USER_PASSWORD;
	if(!userEmail||!userPassword)throw new Error('The isolated E2E user fixture is unavailable.');

	let credentialSubmissions=0;
	let sessionLookups=0;
	const destinationNavigations:string[]=[];
	page.on('request',request=>{
		const url=new URL(request.url());
		if(request.method()==='POST'&&url.pathname.endsWith('/api/auth/callback/credentials'))credentialSubmissions++;
		if(url.pathname.endsWith('/api/auth/session'))sessionLookups++;
	});
	page.on('framenavigated',frame=>{
		if(frame===page.mainFrame()&&new URL(frame.url()).pathname==='/markets')destinationNavigations.push(frame.url());
	});

	await page.goto('/login?callbackUrl=%2Fmarkets');
	const sessionLookupsBeforeSubmit=sessionLookups;
	await page.getByLabel('Email address').fill(userEmail);
	await page.getByLabel('Password',{exact:true}).fill(userPassword);
	await page.getByRole('button',{name:'Sign in'}).click();
	await expect(page).toHaveURL(/\/markets(?:[/?#]|$)/);
	await expect.poll(()=>credentialSubmissions).toBe(1);
	await expect.poll(()=>sessionLookups).toBe(sessionLookupsBeforeSubmit+1);
	await page.waitForTimeout(1100);

	expect(destinationNavigations).toHaveLength(1);
	expect(page.url()).not.toContain('/dashboard');
	expect(credentialSubmissions).toBe(1);
	expect(sessionLookups).toBe(sessionLookupsBeforeSubmit+1);
});

test('does not navigate until the refreshed session confirms sign-in',async({page})=>{
	await page.route('**/api/auth/csrf',route=>route.fulfill({json:{csrfToken:'test-csrf-token'}}));
	await page.route('**/api/auth/providers',route=>route.fulfill({json:{
		credentials:{
			id:'credentials',
			name:'credentials',
			type:'credentials',
			signinUrl:'/api/auth/signin/credentials',
			callbackUrl:'/api/auth/callback/credentials',
		},
	}}));
	await page.route('**/api/auth/callback/credentials',route=>route.fulfill({
		json:{url:new URL('/login',route.request().url()).toString()},
	}));
	await page.route('**/api/auth/session',route=>route.fulfill({json:{}}));

	await page.goto('/login');
	await page.getByLabel('Email address').fill('client@example.invalid');
	await page.getByLabel('Password',{exact:true}).fill('CorrectPassword42');
	await page.getByRole('button',{name:'Sign in'}).click();

	await expect(page).toHaveURL(/\/login(?:[/?#]|$)/);
	await expect(page.locator('.auth-signin-card').getByRole('alert')).toBeVisible();
});

test('authenticated trade page survives refresh without browser URL errors',async({page})=>{
	const userEmail=process.env.AUREVIA_E2E_USER_EMAIL;
	const userPassword=process.env.AUREVIA_E2E_USER_PASSWORD;
	if(!userEmail||!userPassword)throw new Error('The isolated E2E user fixture is unavailable.');

	const pageErrors:string[]=[];
	page.on('pageerror',error=>pageErrors.push(error.message));
	await page.goto('/login');
	await page.getByLabel('Email address').fill(userEmail);
	await page.getByLabel('Password',{exact:true}).fill(userPassword);
	await page.getByRole('button',{name:'Sign in'}).click();
	await expect(page).toHaveURL(/\/dashboard(?:[/?#]|$)/);
	await page.goto('/trade');
	await expect(page.locator('.live-chart-toolbar')).toBeVisible();
	await page.reload();
	await expect(page).not.toHaveURL(/\/login(?:[/?#]|$)/);
	await expect(page.locator('.live-chart-toolbar')).toBeVisible();
	expect(pageErrors.filter(message=>message.toLowerCase().includes('string did not match the expected pattern'))).toEqual([]);
});

test('active sessions can be hidden and shown four at a time',async({page})=>{
	const userEmail=process.env.AUREVIA_E2E_USER_EMAIL;
	const userPassword=process.env.AUREVIA_E2E_USER_PASSWORD;
	if(!userEmail||!userPassword)throw new Error('The isolated E2E user fixture is unavailable.');

	await page.goto('/login');
	await page.getByLabel('Email address').fill(userEmail);
	await page.getByLabel('Password',{exact:true}).fill(userPassword);
	await page.getByRole('button',{name:'Sign in'}).click();
	await expect(page).toHaveURL(/\/dashboard(?:[/?#]|$)/);

	const timestamp=new Date().toISOString();
	await page.route('**/api/security/sessions',async route=>{
		if(route.request().method()!=='GET')return route.continue();
		await route.fulfill({json:{deviceAssociationAvailable:true,sessions:Array.from({length:9},(_,index)=>({
			id:`session-${index+1}`,
			deviceLabel:`Test device ${index+1}`,
			createdAt:timestamp,
			lastActivityAt:timestamp,
			expiresAt:timestamp,
			current:index===0,
			deviceAssociated:true,
		}))}});
	});

	await page.goto('/settings#security');
	const sessionToggle=page.getByRole('button',{name:'Show active sessions'});
	await expect(sessionToggle).toBeVisible();
	await expect(sessionToggle).toHaveAttribute('aria-expanded','false');
	await expect(page.locator('.security-session-list')).toHaveCount(0);
	await sessionToggle.click();
	const rows=page.locator('.security-session-list > li');
	await expect(rows).toHaveCount(4);
	await expect(page.getByText('Page 1 of 3')).toBeVisible();
	await page.getByRole('button',{name:'Next sessions'}).click();
	await expect(rows).toHaveCount(4);
	await expect(rows.first()).toContainText('Test device 5');
	await expect(page.getByText('Page 2 of 3')).toBeVisible();
	await page.getByRole('button',{name:'Hide active sessions'}).click();
	await expect(page.locator('.security-session-list')).toHaveCount(0);
});

test('home account menu has a clear label and opens the account navigation',async({page})=>{
	const userEmail=process.env.AUREVIA_E2E_USER_EMAIL;
	const userPassword=process.env.AUREVIA_E2E_USER_PASSWORD;
	if(!userEmail||!userPassword)throw new Error('The isolated E2E user fixture is unavailable.');

	await page.goto('/login');
	await page.getByLabel('Email address').fill(userEmail);
	await page.getByLabel('Password',{exact:true}).fill(userPassword);
	await page.getByRole('button',{name:'Sign in'}).click();
	await expect(page).toHaveURL(/\/dashboard(?:[/?#]|$)/);
	await page.goto('/');

	const menu=page.getByRole('button',{name:'Open account navigation'});
	await expect(menu).toContainText('Menu');
	await menu.click();
	await expect(page.getByRole('dialog',{name:'More'})).toBeVisible();
	await expect(page.getByRole('button',{name:'Close account navigation'})).toBeVisible();
});
