export const AUTH_SESSION_MAX_AGE_SECONDS=100*365*24*60*60;
export const AUTH_SESSION_DEFAULT_MAX_AGE_SECONDS=AUTH_SESSION_MAX_AGE_SECONDS;
export const AUTH_SESSION_REMEMBERED_MAX_AGE_SECONDS=AUTH_SESSION_MAX_AGE_SECONDS;

export function getAuthSessionCookieName(useSecureCookies:boolean){
	return `${useSecureCookies?'__Secure-':''}next-auth.session-token`;
}

export function getAuthSessionMaxAge(_rememberDevice:boolean){
	return AUTH_SESSION_MAX_AGE_SECONDS;
}

export function isAuthSessionExpired(updatedAt:Date|null,now=Date.now(),maxAgeSeconds=AUTH_SESSION_DEFAULT_MAX_AGE_SECONDS){
	return !updatedAt||now-updatedAt.getTime()>=maxAgeSeconds*1000;
}