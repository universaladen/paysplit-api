/**
 * Dojah KYC adapter (Nigeria). Three checks against Dojah's sandbox:
 *  1. Liveness on the selfie:        POST /api/v1/ml/liveness
 *  2. BVN or NIN lookup + selfie face match:
 *       POST /api/v1/kyc/bvn/verify  { bvn, selfie_image }
 *       POST /api/v1/kyc/nin/verify  { nin, selfie_image }
 * Sandbox test identities: BVN 22222222222, NIN 70123456789.
 * Docs: https://api-docs.dojah.io
 */
import { ProviderError } from '../lib/errors.js';
import type { KycCheckInput, KycCheckResult, KycProvider } from '../ports/index.js';
import { extractMessage, providerFetch } from './http.js';

const P = 'dojah';

export class DojahKycProvider implements KycProvider {
  readonly name = P;

  constructor(
    private readonly baseUrl: string,
    private readonly appId: string,
    private readonly secretKey: string,
    /** Selfie face-match confidence (0-100) required to pass. */
    private readonly minConfidence = 60,
  ) {}

  supports(country: string): boolean {
    return country.toUpperCase() === 'NG';
  }

  private async post<T>(path: string, body: unknown) {
    return providerFetch<T>(P, `${this.baseUrl}${path}`, {
      method: 'POST',
      headers: { AppId: this.appId, Authorization: this.secretKey, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      timeoutMs: 45_000,
    });
  }

  async verify(input: KycCheckInput): Promise<KycCheckResult> {
    const image = input.selfieImageBase64.replace(/^data:image\/\w+;base64,/, '');

    // 1. Liveness
    const live = await this.post<{ entity?: { liveness?: { liveness_check?: boolean; liveness_probability?: number } }; error?: string }>('/api/v1/ml/liveness', { image });
    if (live.status >= 400 && live.status !== 400) throw new ProviderError(P, extractMessage(live.body), false, live.status);
    const livenessPassed = live.status < 400 && live.body.entity?.liveness?.liveness_check === true;

    // 2. ID lookup + face match
    const path = input.idType === 'BVN' ? '/api/v1/kyc/bvn/verify' : '/api/v1/kyc/nin/verify';
    const idBody = input.idType === 'BVN' ? { bvn: input.idNumber, selfie_image: image } : { nin: input.idNumber, selfie_image: image };
    const id = await this.post<{
      entity?: {
        first_name?: string;
        last_name?: string;
        firstname?: string;
        surname?: string;
        bvn?: string;
        nin?: string;
        selfie_verification?: { confidence_value?: number; match?: boolean };
      };
      error?: string;
      reference_id?: string;
    }>(path, idBody);

    if (id.status === 401 || id.status === 403) throw new ProviderError(P, `authentication failed: ${extractMessage(id.body)}`, false, id.status);
    const e = id.body.entity;
    const idFound = id.status < 400 && !!e && !!(e.first_name || e.firstname || e.last_name || e.surname);
    const sv = e?.selfie_verification;
    const faceMatchPassed = !!sv && (sv.match === true || (sv.confidence_value ?? 0) >= this.minConfidence);

    return {
      provider: P,
      providerReference: id.body.reference_id ?? null,
      idFound,
      idFirstName: e?.first_name ?? e?.firstname ?? null,
      idLastName: e?.last_name ?? e?.surname ?? null,
      livenessPassed,
      faceMatchPassed: idFound && faceMatchPassed,
      needsReview: false,
      reason: idFound ? null : extractMessage(id.body),
    };
  }
}
