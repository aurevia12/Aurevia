import {createHmac} from 'node:crypto';
import {afterEach,describe,expect,it,vi} from 'vitest';
import type {ExecutionProvider} from '../lib/providers/contracts';
import {getExecutionProvider,getExecutionProviderOrThrow,getExecutionProviderStatus,registerExecutionProvider,verifyHmacSha256} from '../lib/providers/registry';
import {isIntegrationId} from '../lib/integration-manager';

afterEach(()=>vi.unstubAllEnvs());

describe('external execution safety boundary',()=>{
	it('keeps external execution disabled',async()=>{
		const status=await getExecutionProviderStatus();
		expect(status.state).toBe('DISABLED');
		expect(status.enabled).toBe(false);
		expect(status.adapterRegistered).toBe(false);
		expect(status.configuredVariables).toEqual({});
		expect(getExecutionProvider()).toBeNull();
		await expect(getExecutionProviderOrThrow()).rejects.toThrow('EXTERNAL_EXECUTION_DISABLED');
	});

	it('refuses to register an external execution adapter',()=>{
		const provider={name:'test',executionMode:'PAPER'} as ExecutionProvider;
		expect(()=>registerExecutionProvider(provider)).toThrow('EXTERNAL_EXECUTION_DISABLED');
	});

	it('verifies webhook HMACs and rejects malformed or incorrect signatures',()=>{
		const body='{"event":"order.updated"}';
		const secret='test-only-provider-webhook-secret';
		const signature=createHmac('sha256',secret).update(body).digest('hex');
		expect(verifyHmacSha256(body,`sha256=${signature}`,secret)).toBe(true);
		expect(verifyHmacSha256(body,signature,'different-test-secret')).toBe(false);
		expect(verifyHmacSha256(body,'not-a-signature',secret)).toBe(false);
	});

	it('rejects adapter registration before it can make a broker request',()=>{
		const fetcher=vi.fn();
		const provider={name:'test-broker',executionMode:'PAPER',healthCheck:fetcher} as unknown as ExecutionProvider;
		expect(()=>registerExecutionProvider(provider)).toThrow('EXTERNAL_EXECUTION_DISABLED');
		expect(fetcher).not.toHaveBeenCalled();
	});
	it('does not register an external payment integration',()=>{
		expect(isIntegrationId('payment')).toBe(false);
	});
});
