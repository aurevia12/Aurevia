import {readFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {describe,expect,it} from 'vitest';

const read = (path:string) => readFileSync(resolve(process.cwd(),path),'utf8');

describe('cross-browser CSS fallbacks',()=>{
  it('includes Safari appearance and text sizing fallbacks',()=>{
    const css=read('styles/device-fit.css');
    expect(css).toContain('-webkit-text-size-adjust');
    expect(css).toContain('-webkit-appearance');
  });

  it('includes Safari backdrop blur fallbacks on overlays',()=>{
    expect(read('app/markets/market-polish.css')).toContain('-webkit-backdrop-filter');
    expect(read('styles/appearance-settings.css')).toContain('-webkit-backdrop-filter');
    expect(read('styles/platform-upgrade.css')).toContain('-webkit-backdrop-filter');
  });

  it('includes Safari transform fallbacks for the account mode and mobile market controls',()=>{
    expect(read('app/experience.css')).toContain('-webkit-transform:translateX(100%)');
    expect(read('app/markets/market-polish.css')).toContain('-webkit-transform:translateX(-105%)');
  });

  it('includes Safari full-height and intro skip fallbacks',()=>{
    expect(read('styles/device-fit.css')).toContain('-webkit-fill-available');
    expect(read('app/cinematic-intro.css')).toContain('100dvh');
    expect(read('app/cinematic-intro.css')).toContain('exchange-intro-skip');
  });

  it('bumps the static service worker cache for Safari updates',()=>{
    expect(read('public/sw.js')).toContain("CACHE_NAME='aurevia-static-v7'");
  });

  it('includes global viewport and touch fallbacks for all browsers',()=>{
    const css=read('styles/device-fit.css');
    expect(css).toContain('text-size-adjust');
    expect(css).toContain('touch-action');
    expect(css).toContain('min-height: 100dvh');
    expect(css).toContain('100vh');
    expect(read('app/experience.css')).toContain('100vh');
    expect(read('app/experience.css')).toContain('100dvh');
  });
});
