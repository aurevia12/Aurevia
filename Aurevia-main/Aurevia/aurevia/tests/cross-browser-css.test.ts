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
});
