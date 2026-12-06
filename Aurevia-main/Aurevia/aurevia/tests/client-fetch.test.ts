import {afterEach,describe,expect,it,vi} from 'vitest';
import {fetchWithTimeout} from '@/lib/client-fetch';

afterEach(()=>{
	vi.useRealTimers();
	vi.unstubAllGlobals();
});

describe('fetchWithTimeout',()=>{
	it('aborts timed-out requests and clears the pending timer',async()=>{
		vi.useFakeTimers();
		const fetcher=vi.fn((_input:RequestInfo|URL,init?:RequestInit)=>new Promise<Response>((_resolve,reject)=>{
			init?.signal?.addEventListener('abort',()=>reject(init.signal?.reason),{once:true});
		}));
		vi.stubGlobal('fetch',fetcher);

		const request=fetchWithTimeout('/api/slow',{},250);
		const rejected=expect(request).rejects.toMatchObject({name:'TimeoutError'});
		await vi.advanceTimersByTimeAsync(250);
		await rejected;

		expect(fetcher.mock.calls[0][1]?.signal?.aborted).toBe(true);
		expect(vi.getTimerCount()).toBe(0);
	});

	it('propagates caller cancellation to the request',async()=>{
		const caller=new AbortController();
		const fetcher=vi.fn((_input:RequestInfo|URL,init?:RequestInit)=>new Promise<Response>((_resolve,reject)=>{
			init?.signal?.addEventListener('abort',()=>reject(init.signal?.reason),{once:true});
		}));
		vi.stubGlobal('fetch',fetcher);

		const request=fetchWithTimeout('/api/obsolete', {signal:caller.signal});
		caller.abort();

		await expect(request).rejects.toMatchObject({name:'AbortError'});
		expect(fetcher.mock.calls[0][1]?.signal?.aborted).toBe(true);
	});

	it('keeps the timeout active until the response body has been consumed',async()=>{
		vi.useFakeTimers();
		const fetcher=vi.fn((_input:RequestInfo|URL,init?:RequestInit)=>Promise.resolve(new Response(new ReadableStream<Uint8Array>({
			start(stream){
				init?.signal?.addEventListener('abort',()=>stream.error(init.signal?.reason),{once:true});
			},
		}))));
		vi.stubGlobal('fetch',fetcher);

		const response=await fetchWithTimeout('/api/slow-body',{},250);
		const body=response.json();
		const rejected=expect(body).rejects.toMatchObject({name:'TimeoutError'});
		await vi.advanceTimersByTimeAsync(250);
		await rejected;

		expect(fetcher.mock.calls[0][1]?.signal?.aborted).toBe(true);
		expect(vi.getTimerCount()).toBe(0);
	});
});
