import {describe,expect,it} from 'vitest';
import {CRYPTO_ASSET_NETWORKS,isCryptoAutoCreditEnabled,normalizeCryptoAsset,normalizeCryptoNetwork,validateCryptoReceivingAddress} from '@/lib/crypto-deposit';

describe('crypto deposit address validation',()=>{
	it('defaults automatic crypto crediting to disabled and rejects true only explicitly',()=>{
		expect(isCryptoAutoCreditEnabled({})).toBe(false);
		expect(isCryptoAutoCreditEnabled({CRYPTO_AUTO_CREDIT_ENABLED:'false'})).toBe(false);
		expect(isCryptoAutoCreditEnabled({CRYPTO_AUTO_CREDIT_ENABLED:'TRUE'})).toBe(true);
	});
	it('supports only explicitly compatible asset and network pairs',()=>{
		expect(CRYPTO_ASSET_NETWORKS.BTC).toEqual(['Bitcoin']);
		expect(normalizeCryptoAsset('btc')).toBe('BTC');
		expect(normalizeCryptoNetwork('Ethereum')).toBe('Ethereum');
		expect(validateCryptoReceivingAddress('BTC','Ethereum','bc1qexample')).toBe('The selected asset is not supported on this network.');
	});

	it('validates EVM, Bitcoin, and TRON address formats',()=>{
		expect(validateCryptoReceivingAddress('USDT','Ethereum','0x1234567890abcdef1234567890abcdef12345678')).toBeNull();
		expect(validateCryptoReceivingAddress('USDT','Ethereum','TAbcdefghijklmnopqrstuvwxyz123456')).toBe('Enter a valid EVM address beginning with 0x.');
		expect(validateCryptoReceivingAddress('BTC','Bitcoin','bc1qxy2kgdygjrsqtzq2n0yrf2493p83kkfjhx0wlh')).toBeNull();
		expect(validateCryptoReceivingAddress('USDT','TRON',`T${'A'.repeat(33)}`)).toBeNull();
	});

	it('rejects empty and unknown selections',()=>{
		expect(normalizeCryptoAsset('DOGE')).toBeNull();
		expect(normalizeCryptoNetwork('Solana')).toBeNull();
		expect(validateCryptoReceivingAddress('DOGE','Solana','anything')).toBe('Choose a supported asset and blockchain network.');
	});
});
