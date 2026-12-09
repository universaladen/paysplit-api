import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { FlutterwaveProvider, koboToNaira, nairaToKobo, normaliseEmail } from '../src/adapters/flutterwave.js';

const flw = new FlutterwaveProvider('FLWSECK_TEST-abc-X', 'FLWSECK_TEST1234567890ab', 'whhash', {
  baseUrl: 'https://example.invalid',
  sandboxBvn: '12345678901',
  testTransferSuffix: '_PMCKDU_1',
  callbackBaseUrl: 'http://localhost:3000',
});

describe('flutterwave adapter', () => {
  it('converts naira decimals to kobo exactly', () => {
    expect(nairaToKobo(600000)).toBe(60_000_000n);
    expect(nairaToKobo('1234.5')).toBe(123_450n);
    expect(nairaToKobo('0.07')).toBe(7n);
    expect(nairaToKobo(100.1)).toBe(10_010n);
    expect(koboToNaira(10_010n)).toBe(100.1);
  });

  it('verifies both webhook signature styles', () => {
    const raw = '{"event":"charge.completed"}';
    expect(flw.verifyWebhookSignature(raw, 'hash:whhash')).toBe(true);
    expect(flw.verifyWebhookSignature(raw, 'hash:wrong!')).toBe(false);
    const sig = createHmac('sha256', 'whhash').update(raw).digest('base64');
    expect(flw.verifyWebhookSignature(raw, `hmac:${sig}`)).toBe(true);
    expect(flw.verifyWebhookSignature(raw, undefined)).toBe(false);
  });

  it('normalizes charge and transfer events', () => {
    const payin = flw.parseWebhook({ event: 'charge.completed', data: { tx_ref: 'PS-PAYIN-1', amount: 600000, currency: 'NGN', status: 'successful', payment_type: 'bank_transfer', customer: { email: 'A@B.com' }, created_at: '2026-12-08T10:00:00Z' } });
    expect(payin).toMatchObject({ kind: 'PAYIN_SUCCESS', providerReference: 'PS-PAYIN-1', amountKobo: 60_000_000n, customerId: 'a@b.com' });
    const failedCharge = flw.parseWebhook({ event: 'charge.completed', data: { tx_ref: 'X', status: 'failed' } });
    expect(failedCharge.kind).toBe('IGNORED');
    const t = flw.parseWebhook({ event: 'transfer.completed', data: { id: 9, reference: 'PS-TRF-ABC_PMCKDU_1', status: 'SUCCESSFUL' } });
    expect(t).toMatchObject({ kind: 'TRANSFER_UPDATE', reference: 'PS-TRF-ABC', status: 'SUCCESS' });
    const f = flw.parseWebhook({ event: 'transfer.completed', data: { id: 9, reference: 'PS-TRF-ABC_PMCKDU_1', status: 'FAILED', complete_message: 'Account closed' } });
    expect(f).toMatchObject({ status: 'FAILED', reason: 'Account closed' });
  });

  it('strips the sandbox email prefix so credits match the user', () => {
    expect(normaliseEmail('ravesb_254b59197871d57a9d09_Ada@Example.com')).toBe('ada@example.com');
    expect(normaliseEmail('ada@example.com')).toBe('ada@example.com');
    const payin = flw.parseWebhook({ event: 'charge.completed', data: { tx_ref: 'R', amount: 1, currency: 'NGN', status: 'successful', customer: { email: 'ravesb_ab12_x@y.com' } } });
    expect(payin).toMatchObject({ customerId: 'x@y.com' });
  });
});
