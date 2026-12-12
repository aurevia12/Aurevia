import {describe,expect,it} from 'vitest';
import {validatePrivateFileUpload} from '@/lib/private-file-validation';

describe('private file upload validation',()=>{
	it('accepts a correctly signed PDF without browser encryption metadata',()=>{
		const bytes=Buffer.from('%PDF-1.7\nprivate evidence');
		const file=new File([bytes],'evidence.pdf',{type:'application/pdf'});

		expect(validatePrivateFileUpload(file,bytes,'tax',12*1024*1024)).toEqual({
			contentType:'application/pdf',
			size:bytes.length,
		});
	});

	it('rejects mismatched file signatures and oversized files',()=>{
		const invalid=new File([Buffer.from('%PDF-')],'evidence.png',{type:'image/png'});
		expect(()=>validatePrivateFileUpload(invalid,Buffer.from('%PDF-'),'kyc',8*1024*1024))
			.toThrow('valid PDF, JPEG, PNG, or WebP');

		const oversized=Buffer.alloc(1024*1024+1);
		Buffer.from('%PDF-').copy(oversized);
		expect(()=>validatePrivateFileUpload(
			new File([oversized],'large.pdf',{type:'application/pdf'}),
			oversized,
			'tax',
			1024*1024,
		)).toThrow('no larger than 1 MB');
	});
});
