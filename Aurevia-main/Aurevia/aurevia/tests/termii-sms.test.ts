import {afterEach,describe,expect,it,vi} from 'vitest';
import {sendTermiiSms,TermiiSmsDeliveryError} from '../lib/termii-sms';

describe('Termii SMS delivery',()=>{
  const keys=['TERMII_API_KEY','TERMII_SENDER_ID','TERMII_BASE_URL','TERMII_SMS_ENABLED'] as const;
  const previous=Object.fromEntries(keys.map(key=>[key,process.env[key]]));
  afterEach(()=>{
    vi.unstubAllGlobals();
    for(const key of keys){const value=previous[key];if(value===undefined)delete process.env[key];else process.env[key]=value;}
  });
  it('does not send outbound SMS until the Termii fallback is explicitly enabled',async()=>{
    process.env.TERMII_API_KEY='test-key';process.env.TERMII_SENDER_ID='AUREVIA';process.env.TERMII_BASE_URL='https://api.ng.termii.com';
    delete process.env.TERMII_SMS_ENABLED;
    const fetchMock=vi.fn();
    vi.stubGlobal('fetch',fetchMock);
    await expect(sendTermiiSms('+2348012345678','Test OTP')).rejects.toMatchObject({failureStage:'configuration'});
    expect(fetchMock).not.toHaveBeenCalled();
  });
  it('sends SMS through Termii using the configured sender and international number',async()=>{
    process.env.TERMII_API_KEY='test-key';process.env.TERMII_SENDER_ID='AUREVIA';process.env.TERMII_BASE_URL='https://api.ng.termii.com';process.env.TERMII_SMS_ENABLED='true';
    const fetchMock=vi.fn().mockResolvedValue(new Response(JSON.stringify({message_id:'msg-123',message:'Successfully Sent'}),{status:200}));
    vi.stubGlobal('fetch',fetchMock);
    await expect(sendTermiiSms('+2348012345678','Test OTP')).resolves.toBe('msg-123');
    expect(fetchMock).toHaveBeenCalledWith('https://api.ng.termii.com/api/sms/send',expect.objectContaining({method:'POST'}));
    const body=JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(body).toMatchObject({api_key:'test-key',to:'2348012345678',from:'AUREVIA',sms:'Test OTP',type:'plain',channel:'dnd'});
  });
  it('does not accept an HTTP success without a message id',async()=>{
    process.env.TERMII_API_KEY='test-key';process.env.TERMII_SENDER_ID='AUREVIA';process.env.TERMII_BASE_URL='https://api.ng.termii.com';process.env.TERMII_SMS_ENABLED='true';
    vi.stubGlobal('fetch',vi.fn().mockResolvedValue(new Response(JSON.stringify({message:'sent'}),{status:200})));
    await expect(sendTermiiSms('+2348012345678','Test')).rejects.toBeInstanceOf(TermiiSmsDeliveryError);
  });

  it('rejects invalid phone numbers before calling Termii',async()=>{
    process.env.TERMII_API_KEY='test-key';process.env.TERMII_SENDER_ID='AUREVIA';process.env.TERMII_BASE_URL='https://api.ng.termii.com';process.env.TERMII_SMS_ENABLED='true';
    const fetchMock=vi.fn();
    vi.stubGlobal('fetch',fetchMock);
    await expect(sendTermiiSms('2348012345678','Test')).rejects.toMatchObject({
      failureStage:'configuration',providerCode:'INVALID_RECIPIENT',
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('preserves a numeric provider retry-after on rate limits',async()=>{
    process.env.TERMII_API_KEY='test-key';process.env.TERMII_SENDER_ID='AUREVIA';process.env.TERMII_BASE_URL='https://api.ng.termii.com';process.env.TERMII_SMS_ENABLED='true';
    vi.stubGlobal('fetch',vi.fn().mockResolvedValue(new Response(JSON.stringify({code:'rate_limited'}),{
      status:429,headers:{'retry-after':'90'},
    })));
    await expect(sendTermiiSms('+2348012345678','Test')).rejects.toMatchObject({
      failureStage:'provider_response',httpStatus:429,retryAfterSeconds:90,
    });
  });
});
