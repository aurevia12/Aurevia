export type CryptoAsset='BTC'|'ETH'|'USDT'|'USDC';
export type CryptoNetwork='Bitcoin'|'Ethereum'|'TRON'|'BNB Smart Chain'|'Polygon';

export function isCryptoAutoCreditEnabled(source:Record<string,string|undefined>={...process.env}):boolean{
	return source.CRYPTO_AUTO_CREDIT_ENABLED?.trim().toLowerCase()==='true';
}

export const CRYPTO_ASSET_NETWORKS:Record<CryptoAsset,CryptoNetwork[]>={
	BTC:['Bitcoin'],
	ETH:['Ethereum','BNB Smart Chain','Polygon'],
	USDT:['Ethereum','TRON','BNB Smart Chain','Polygon'],
	USDC:['Ethereum','TRON','BNB Smart Chain','Polygon'],
};

export function normalizeCryptoAsset(value:string):CryptoAsset|null{
	const normalized=value.trim().toUpperCase();
	return ['BTC','ETH','USDT','USDC'].includes(normalized)?normalized as CryptoAsset:null;
}

export function normalizeCryptoNetwork(value:string):CryptoNetwork|null{
	const normalized=value.trim();
	return ['Bitcoin','Ethereum','TRON','BNB Smart Chain','Polygon'].includes(normalized)?normalized as CryptoNetwork:null;
}

export function validateCryptoReceivingAddress(asset:string,network:string,address:string):string|null{
	const normalizedAsset=normalizeCryptoAsset(asset);
	const normalizedNetwork=normalizeCryptoNetwork(network);
	const value=address.trim();
	if(!normalizedAsset||!normalizedNetwork)return 'Choose a supported asset and blockchain network.';
	if(!CRYPTO_ASSET_NETWORKS[normalizedAsset].includes(normalizedNetwork))return 'The selected asset is not supported on this network.';
	if(normalizedNetwork==='Bitcoin'){
		if(!/^(?:[13][a-km-zA-HJ-NP-Z1-9]{25,34}|bc1[a-z0-9]{11,71})$/i.test(value))return 'Enter a valid Bitcoin network address.';
		return null;
	}
	if(normalizedNetwork==='TRON'){
		if(!/^T[A-Za-z0-9]{33}$/.test(value))return 'Enter a valid TRON network address.';
		return null;
	}
	if(!/^0x[a-fA-F0-9]{40}$/.test(value))return 'Enter a valid EVM address beginning with 0x.';
	return null;
}
