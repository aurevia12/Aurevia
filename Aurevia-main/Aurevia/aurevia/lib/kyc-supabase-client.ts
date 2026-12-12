import 'server-only';
import {getServerConfiguration} from './config/env';
import {supabaseApiKeyHeaders} from './supabase-api-key-headers';

export const kycEvidenceBucket = 'kyc-evidence';

export type KycSupabaseClient = {
  url: string;
  bucket: typeof kycEvidenceBucket;
  request(path: string, init?: RequestInit): Promise<Response>;
};

export function createKycSupabaseClient(): KycSupabaseClient {
  const serverConfiguration = getServerConfiguration();
  const config = serverConfiguration.kycStorage;
  if (!config.url || !config.serviceRoleKey) {
    throw new Error(config.url?'KYC_STORAGE_KEY_CONFIGURATION_INVALID':'KYC_STORAGE_CONFIGURATION_MISSING');
  }
  if(!config.storageAuthorizationKey){
    throw new Error('KYC_STORAGE_AUTHORIZATION_JWT_REQUIRED');
  }

  let parsed:URL;
  try{parsed=new URL(config.url)}
  catch{throw new Error('KYC_STORAGE_URL_INVALID')}
  const isLocalHttp = parsed.protocol === 'http:' && ['localhost', '127.0.0.1', '::1'].includes(parsed.hostname);
  if ((parsed.protocol !== 'https:' && !isLocalHttp)
    || parsed.username
    || parsed.password
    || parsed.pathname !== '/'
    || parsed.search
    || parsed.hash) {
    throw new Error('KYC_STORAGE_URL_INVALID');
  }

  const serviceRoleKey = config.serviceRoleKey;
  const authorizationKey=config.storageAuthorizationKey;
  return {
    url: config.url,
    bucket: config.bucket,
    async request(path, init = {}) {
      const headers = supabaseApiKeyHeaders(serviceRoleKey, init.headers);
      headers.set('Authorization',`Bearer ${authorizationKey}`);
      const method=(init.method||'GET').toUpperCase();
      const attempts=method==='GET'?3:1;
      for(let attempt=1;attempt<=attempts;attempt++){
        try{
          const response=await fetch(`${config.url}/storage/v1/${path}`, {...init, headers});
          if(attempt<attempts&&[502,503,504].includes(response.status)){
            await new Promise(resolve=>setTimeout(resolve,150*attempt));
            continue;
          }
          return response;
        }catch(error){
          if(attempt===attempts||method!=='GET'||!isTransientNetworkError(error))throw error;
          await new Promise(resolve=>setTimeout(resolve,150*attempt));
        }
      }
      throw new Error('KYC_STORAGE_REQUEST_FAILED');
    },
  };
}

function isTransientNetworkError(error:unknown){
  let current=error;
  for(let depth=0;depth<4&&current instanceof Error;depth++,current=current.cause){
    if(current&&typeof current==='object'&&'code'in current&&typeof current.code==='string'){
      if(['EAI_AGAIN','ECONNRESET','ETIMEDOUT','ECONNREFUSED'].includes(current.code))return true;
    }
  }
  return false;
}
