import {describe,expect,it} from 'vitest';
import {removeSimulatedLabels} from '@/lib/display-copy';

describe('S2 user-facing terminology',()=>{
	it('uses S2 for simulation language without changing internal account mode labels',()=>{
		expect(removeSimulatedLabels('REAL simulated trading')).toBe('REAL S2 trading');
		expect(removeSimulatedLabels('DEMO simulations')).toBe('DEMO S2');
		expect(removeSimulatedLabels('simulation-only practice')).toBe('S2-only practice');
	});
});
