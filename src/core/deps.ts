import type { Config } from '../config.js';
import type { Db } from '../db.js';
import type { FieldCipher } from '../lib/crypto.js';
import type { AuthProvider, EmailProvider, KycProvider, PaymentProvider } from '../ports/index.js';

export interface Logger {
  info: (obj: object, msg?: string) => void;
  warn: (obj: object, msg?: string) => void;
  error: (obj: object, msg?: string) => void;
}

/** Everything the core needs, injected (so tests can swap providers for in-memory fakes). */
export interface Deps {
  db: Db;
  config: Config;
  auth: AuthProvider;
  kycProviders: KycProvider[];
  payments: PaymentProvider;
  email: EmailProvider;
  cipher: FieldCipher;
  log: Logger;
  /** Wakes the job worker (no-op when not running). */
  kickWorker: () => void;
}

/** Region router: picks the KYC adapter for the user's country. */
export function kycProviderFor(deps: Deps, country: string): KycProvider | null {
  return deps.kycProviders.find((p) => p.supports(country)) ?? null;
}
