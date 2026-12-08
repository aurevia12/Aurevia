import {beforeEach,describe,expect,it,vi} from 'vitest';

const mocks=vi.hoisted(()=>({getServerSession:vi.fn(),getLegalAcceptanceStatus:vi.fn(),userFindUnique:vi.fn()}));

vi.mock('next-auth',()=>({getServerSession:mocks.getServerSession}));
vi.mock('@/lib/auth-options',()=>({authOptions:{}}));
vi.mock('@/lib/legal-acceptance',()=>({getLegalAcceptanceStatus:mocks.getLegalAcceptanceStatus}));
vi.mock('@/lib/db',()=>({db:{user:{findUnique:mocks.userFindUnique,count:vi.fn().mockResolvedValue(1)}}}));
vi.mock('@/lib/single-admin',()=>({assertPrimaryAdminAccount:vi.fn().mockResolvedValue({id:'admin-1',role:'ADMIN',status:'ACTIVE',email:'admin@example.test'})}));

import {requireAdmin,requireFinancialReviewer,requireUser} from '../lib/auth';

describe('administrator and customer session boundaries',()=>{
	beforeEach(()=>{
		vi.resetAllMocks();
		mocks.getLegalAcceptanceStatus.mockResolvedValue([{accepted:true}]);
	});

	it('allows a customer session only through the customer guard',async()=>{
		const customer={id:'customer-1',role:'USER',sessionHash:'a'.repeat(64)};
		mocks.getServerSession.mockResolvedValue({user:customer});
		await expect(requireUser({skipTermsAcceptance:true})).resolves.toMatchObject(customer);
		await expect(requireAdmin()).rejects.toThrow('FORBIDDEN');
	});

	it('allows an administrator session only through the administrator guard',async()=>{
		const admin={id:'admin-1',role:'ADMIN',sessionHash:'b'.repeat(64)};
		mocks.getServerSession.mockResolvedValue({user:admin});
		await expect(requireAdmin({skipTermsAcceptance:true})).resolves.toMatchObject(admin);
		await expect(requireUser()).rejects.toThrow('FORBIDDEN');
	});

	it('allows REVIEWER access only through the scoped financial-review guard',async()=>{
		const reviewer={id:'reviewer-1',role:'REVIEWER',sessionHash:'c'.repeat(64)};
		mocks.getServerSession.mockResolvedValue({user:reviewer});
		mocks.userFindUnique.mockResolvedValue({role:'REVIEWER',status:'ACTIVE'});

		await expect(requireAdmin()).rejects.toThrow('FORBIDDEN');
		await expect(requireFinancialReviewer({skipTermsAcceptance:true})).resolves.toMatchObject(reviewer);
	});

	it('rejects signed-out sessions from both guards',async()=>{
		mocks.getServerSession.mockResolvedValue(null);
		await expect(requireUser()).rejects.toThrow('UNAUTHORIZED');
		await expect(requireAdmin()).rejects.toThrow('UNAUTHORIZED');
	});

	it('blocks authenticated users from protected APIs until every current policy is accepted',async()=>{
		mocks.getServerSession.mockResolvedValue({user:{id:'customer-1',role:'USER',sessionHash:'a'.repeat(64)}});
		mocks.getLegalAcceptanceStatus.mockResolvedValue([{accepted:true},{accepted:false}]);
		await expect(requireUser()).rejects.toThrow('FORBIDDEN');
		await expect(requireUser({skipTermsAcceptance:true})).resolves.toMatchObject({id:'customer-1'});
	});
});
