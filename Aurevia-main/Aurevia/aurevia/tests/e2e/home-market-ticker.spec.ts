import {expect,test,waitForStartup} from './fixtures';

test('homepage ticker loops seamlessly, pauses on desktop hover, and honors reduced motion',async({page})=>{
	const updatedAt=new Date().toISOString();
	await page.route('**/api/live-markets**',route=>route.fulfill({
		status:200,
		contentType:'application/json',
		body:JSON.stringify({
			marketDataStatus:'LIVE',
			quotes:['BTC','AAPL'].map(id=>({
				asset:{id,name:id,currency:'USD'},
				price:100,
				changePercent:1.25,
				changeKnown:true,
				updatedAt,
				isStale:false,
				source:'Yahoo Finance',
			})),
		}),
	}));
	await page.emulateMedia({reducedMotion:'no-preference'});
	await page.setViewportSize({width:1440,height:900});
	await page.goto('/');
	await waitForStartup(page);
	const ticker=page.getByRole('complementary',{name:'Market updates'});
	await expect(ticker).toHaveAttribute('data-market-status','ready');
	const tickerWindow=ticker.locator('.global-market-ticker-window');
	const track=ticker.locator('.global-market-ticker-track');
	await expect(track).toBeVisible();
	await expect.poll(()=>track.evaluate(element=>getComputedStyle(element).animationName)).toBe('global-market-scroll');
	const firstSet=ticker.locator('.global-market-ticker-set').first();
	const secondSet=ticker.locator('.global-market-ticker-set').nth(1);
	await expect.poll(async()=>firstSet.evaluate(element=>element.getBoundingClientRect().width>=(element.closest<HTMLElement>('.global-market-ticker-window')?.clientWidth??0))).toBe(true);
	const firstWidth=await firstSet.evaluate(element=>element.getBoundingClientRect().width);
	const secondWidth=await secondSet.evaluate(element=>element.getBoundingClientRect().width);
	expect(Math.abs(firstWidth-secondWidth)).toBeLessThanOrEqual(1);
	await page.mouse.move(10,10);
	await expect.poll(()=>track.evaluate(element=>getComputedStyle(element).animationPlayState)).toBe('running');
	const animationTimeBefore=await track.evaluate(element=>Number(element.getAnimations()[0]?.currentTime||0));
	await expect.poll(()=>track.evaluate(element=>Number(element.getAnimations()[0]?.currentTime||0)),{timeout:3_000}).toBeGreaterThan(animationTimeBefore);
	await ticker.hover();
	await expect.poll(()=>track.evaluate(element=>getComputedStyle(element).animationPlayState)).toBe('paused');
	await page.mouse.move(10,10);
	await expect.poll(()=>track.evaluate(element=>getComputedStyle(element).animationPlayState)).toBe('running');

	await page.setViewportSize({width:390,height:844});
	await expect.poll(async()=>firstSet.evaluate(element=>element.getBoundingClientRect().width>=(element.closest<HTMLElement>('.global-market-ticker-window')?.clientWidth??0))).toBe(true);
	await page.emulateMedia({reducedMotion:'reduce'});
	await expect.poll(()=>track.evaluate(element=>getComputedStyle(element).animationName)).toBe('none');
	await expect(tickerWindow).toHaveCSS('overflow-x','auto');
});
