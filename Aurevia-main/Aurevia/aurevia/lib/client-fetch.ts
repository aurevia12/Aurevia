const defaultRequestTimeoutMs=8_000;

export async function fetchWithTimeout(
	input:RequestInfo|URL,
	init:RequestInit={},
	timeoutMs=defaultRequestTimeoutMs,
):Promise<Response>{
	const controller=new AbortController();
	const callerSignal=init.signal;
	const timer:{handle?:ReturnType<typeof setTimeout>}={};
	let cleaned=false;
	const cleanup=()=>{
		if(cleaned)return;
		cleaned=true;
		if(timer.handle!==undefined)clearTimeout(timer.handle);
		callerSignal?.removeEventListener('abort',abortFromCaller);
	};
	const abortFromCaller=()=>{
		controller.abort(callerSignal?.reason);
		cleanup();
	};
	if(callerSignal?.aborted){
		controller.abort(callerSignal.reason);
		return fetch(input,{...init,signal:controller.signal});
	}
	callerSignal?.addEventListener('abort',abortFromCaller,{once:true});
	timer.handle=setTimeout(()=>{
		controller.abort(new DOMException('The request timed out.','TimeoutError'));
		cleanup();
	},timeoutMs);
	try{
		const response=await fetch(input,{...init,signal:controller.signal});
		if(!response.body){
			cleanup();
			return response;
		}
		const reader=response.body.getReader();
		const body=new ReadableStream<Uint8Array>({
			async pull(stream){
				try{
					const result=await reader.read();
					if(result.done){
						cleanup();
						stream.close();
					}else stream.enqueue(result.value);
				}catch(error){
					cleanup();
					stream.error(error);
				}
			},
			async cancel(reason){
				cleanup();
				controller.abort(reason);
				await reader.cancel(reason);
			},
		});
		return new Response(body,{status:response.status,statusText:response.statusText,headers:response.headers});
	}catch(error){
		cleanup();
		throw error;
	}
}
