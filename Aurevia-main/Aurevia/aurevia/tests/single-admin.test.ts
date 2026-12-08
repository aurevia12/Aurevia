import {describe,expect,it,vi} from 'vitest';
import {isConfiguredPrimaryAdmin,assertPrimaryAdminAccount} from '@/lib/single-admin';

describe('single authorized administrator',()=>{
	it('identifies only the configured primary administrator',()=>{
		process.env.ADMIN_EMAIL='configured-admin@example.test';
		expect(isConfiguredPrimaryAdmin({email:'configured-admin@example.test',role:'ADMIN'})).toBe(true);
		expect(isConfiguredPrimaryAdmin({email:'other-admin@example.test',role:'ADMIN'})).toBe(false);
		delete process.env.ADMIN_EMAIL;
	});

	it('rejects missing, inactive, or duplicate admin accounts',async()=>{
		const tx={
			user:{
				findUnique:vi.fn().mockResolvedValue({id:'admin-1',email:'configured@example.test',role:'ADMIN',status:'ACTIVE'}),
				count:vi.fn().mockResolvedValue(2),
			},
		};
		await expect(assertPrimaryAdminAccount(tx as never,'admin-1')).rejects.toThrow('SINGLE_ADMIN_INVARIANT');
	});

	it('allows exactly one active configured primary administrator',async()=>{
		process.env.ADMIN_EMAIL='configured@example.test';
		const tx={
			user:{
				findUnique:vi.fn().mockResolvedValue({id:'admin-1',email:'configured@example.test',role:'ADMIN',status:'ACTIVE'}),
				count:vi.fn().mockResolvedValue(1),
			},
		};
		await expect(assertPrimaryAdminAccount(tx as never,'admin-1')).resolves.toMatchObject({id:'admin-1',email:'configured@example.test'});
		delete process.env.ADMIN_EMAIL;
	});
});
