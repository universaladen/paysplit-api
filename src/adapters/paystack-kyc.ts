/**
 * Paystack BVN validation as a KYC provider (Nigeria, test mode).
 *
 * Paystack checks that the BVN belongs to the owner of the given bank account and that the
 * names match ("customer identification"). It does not run liveness or a face match, so those
 * checks are reported as null (not performed) rather than passed.
 *
 * Flow: create/fetch the Paystack customer by email -> POST /customer/{code}/identification ->
 * poll GET /customer/{code} until `identified` is true. Paystack finishes this asynchronously;
 * if it has not confirmed within the poll window, the user is asked to retry (never approved unconfirmed).
 * Docs: https://paystack.com/docs/identity-verification/validate-customer/
 */
import { ProviderError } from '../lib/errors.js';
import type { IdType, KycCheckInput, KycCheckResult, KycProvider } from '../ports/index.js';
import { extractMessage, providerFetch } from './http.js';

const P = 'paystack-kyc';

export class PaystackKycProvider implements KycProvider {
  readonly name = P;
  readonly requires = { selfie: false, bankAccount: true, idTypes: ['BVN'] as IdType[] };

  constructor(
    private readonly secretKey: string,
    private readonly baseUrl = 'https://api.paystack.co',
    private readonly poll = { attempts: 10, intervalMs: 2000 },
  ) {}

  supports(country: string): boolean {
    return country.toUpperCase() === 'NG';
  }

  private call<T>(method: string, path: string, body?: unknown) {
    return providerFetch<{ status: boolean; message: string; data: T }>(P, `${this.baseUrl}${path}`, {
      method,
      headers: { Authorization: `Bearer ${this.secretKey}`, 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
      timeoutMs: 20_000,
    });
  }

  async verify(input: KycCheckInput): Promise<KycCheckResult> {
    if (input.idType !== 'BVN') throw new ProviderError(P, 'only BVN is supported', false);
    if (!input.bankAccount) throw new ProviderError(P, 'bank account is required', false);

    const c = await this.call<{ customer_code: string }>('POST', '/customer', { email: input.email, first_name: input.firstName, last_name: input.lastName });
    if (c.status >= 400 || !c.body.status) throw new ProviderError(P, extractMessage(c.body), false, c.status);
    const code = c.body.data.customer_code;

    const base = { provider: P, providerReference: code, livenessPassed: null, faceMatchPassed: null };
    const idr = await this.call('POST', `/customer/${code}/identification`, {
      country: 'NG',
      type: 'bank_account',
      bvn: input.idNumber,
      bank_code: input.bankAccount.bankCode,
      account_number: input.bankAccount.accountNumber,
      first_name: input.firstName,
      last_name: input.lastName,
    });
    if (idr.status >= 400 || !idr.body.status) {
      // A 4xx here means Paystack rejected the details (e.g. invalid BVN or account).
      return { ...base, idFound: false, idFirstName: null, idLastName: null, needsReview: false, reason: extractMessage(idr.body) };
    }

    for (let i = 0; i < this.poll.attempts; i++) {
      await new Promise((r) => setTimeout(r, this.poll.intervalMs));
      const cust = await this.call<{ identified?: boolean; first_name?: string; last_name?: string }>('GET', `/customer/${code}`);
      if (cust.status < 400 && cust.body.data?.identified) {
        // Paystack matched the BVN to the account holder using the names we sent.
        return { ...base, idFound: true, idFirstName: input.firstName, idLastName: input.lastName, needsReview: false, reason: null };
      }
    }
    // Not confirmed: treat as not verified (never approve on an unconfirmed check). The user can retry.
    return { ...base, idFound: false, idFirstName: null, idLastName: null, needsReview: false, reason: 'Your BVN could not be confirmed against this bank account. Check the details and try again.' };
  }
}
