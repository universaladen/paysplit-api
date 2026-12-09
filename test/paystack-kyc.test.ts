import { afterEach, describe, expect, it, vi } from 'vitest';
import { PaystackKycProvider } from '../src/adapters/paystack-kyc.js';
import { decide } from '../src/core/kyc.js';

const input = {
  country: 'NG',
  idType: 'BVN' as const,
  idNumber: '20012345678',
  bankAccount: { accountNumber: '0000000000', bankCode: '001' },
  email: 'ada@example.com',
  firstName: 'Ada',
  lastName: 'Tester',
};

function stubPaystack(opts: { identifyStatus?: number; identifiedAfter?: number }) {
  let polls = 0;
  const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith('/customer') && init?.method === 'POST') return json(200, { status: true, message: 'ok', data: { customer_code: 'CUS_1' } });
      if (url.endsWith('/identification')) {
        const s = opts.identifyStatus ?? 202;
        return json(s, s < 400 ? { status: true, message: 'Customer Identification in progress' } : { status: false, message: 'Invalid BVN' });
      }
      if (url.endsWith('/customer/CUS_1')) {
        polls++;
        return json(200, { status: true, message: 'ok', data: { identified: opts.identifiedAfter !== undefined && polls >= opts.identifiedAfter } });
      }
      return json(404, { status: false, message: 'unexpected ' + url });
    }),
  );
}

const kyc = new PaystackKycProvider('sk_test_x', 'https://api.paystack.co', { attempts: 3, intervalMs: 1 });

describe('Paystack BVN KYC adapter', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('approves once Paystack confirms the BVN, with liveness/face reported as not performed', async () => {
    stubPaystack({ identifiedAfter: 2 });
    const r = await kyc.verify(input);
    expect(r).toMatchObject({ idFound: true, livenessPassed: null, faceMatchPassed: null, providerReference: 'CUS_1' });
    expect(decide({ firstName: 'Ada', lastName: 'Tester' }, r).status).toBe('APPROVED');
  });

  it('asks the user to retry when Paystack rejects the details', async () => {
    stubPaystack({ identifyStatus: 400 });
    const r = await kyc.verify(input);
    expect(r).toMatchObject({ idFound: false, reason: 'Invalid BVN' });
    expect(decide({ firstName: 'Ada', lastName: 'Tester' }, r).status).toBe('ACTION_REQUIRED');
  });

  it('never approves an unconfirmed check', async () => {
    stubPaystack({});
    const r = await kyc.verify(input);
    expect(decide({ firstName: 'Ada', lastName: 'Tester' }, r).status).toBe('ACTION_REQUIRED');
  });

  it('only accepts BVN with a bank account', async () => {
    await expect(kyc.verify({ ...input, idType: 'NIN' })).rejects.toThrow(/BVN/);
    expect(kyc.requires).toEqual({ selfie: false, bankAccount: true, idTypes: ['BVN'] });
  });
});
