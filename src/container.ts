import { FlutterwaveProvider } from './adapters/flutterwave.js';
import { PaystackProvider } from './adapters/paystack.js';
import { PaystackKycProvider } from './adapters/paystack-kyc.js';
import { LogEmailProvider, ResendEmailProvider } from './adapters/resend.js';
import { SupabaseAuthProvider } from './adapters/supabase-auth.js';
import type { Config } from './config.js';
import type { Deps, Logger } from './core/deps.js';
import { createDb } from './db.js';
import { FieldCipher } from './lib/crypto.js';

function required(config: Config, keys: (keyof Config)[]) {
  const missing = keys.filter((k) => !config[k]);
  if (missing.length) throw new Error(`Missing required provider configuration: ${missing.join(', ')}`);
}

/** Wires the real provider adapters from configuration. */
export function createDeps(config: Config, log: Logger): Deps {
  required(config, ['SUPABASE_URL', 'SUPABASE_ANON_KEY', 'SUPABASE_SERVICE_ROLE_KEY']);
  // KYC (Nigeria): Paystack BVN validation. More providers can be added behind the KycProvider port.
  const kycProviders = config.PAYSTACK_SECRET_KEY ? [new PaystackKycProvider(config.PAYSTACK_SECRET_KEY, config.PAYSTACK_BASE_URL)] : [];
  if (kycProviders.length === 0) log.warn({}, 'PAYSTACK_SECRET_KEY not set: identity verification is disabled');
  required(config, config.PAYMENT_PROVIDER === 'flutterwave' ? ['FLW_SECRET_KEY', 'FLW_ENCRYPTION_KEY', 'FLW_WEBHOOK_HASH'] : ['PAYSTACK_SECRET_KEY']);
  const payments =
    config.PAYMENT_PROVIDER === 'flutterwave'
      ? new FlutterwaveProvider(config.FLW_SECRET_KEY!, config.FLW_ENCRYPTION_KEY!, config.FLW_WEBHOOK_HASH!, {
          baseUrl: config.FLW_BASE_URL,
          sandboxBvn: config.FLW_SANDBOX_BVN,
          testTransferSuffix: config.FLW_TEST_TRANSFER_SUFFIX,
          callbackBaseUrl: config.PUBLIC_BASE_URL,
          nameEnquiryFallback: config.PAYSTACK_SECRET_KEY
            ? (input) => new PaystackProvider(config.PAYSTACK_SECRET_KEY!, config.PAYSTACK_BASE_URL, config.PAYSTACK_DVA_PREFERRED_BANK).resolveAccount(input)
            : undefined,
        })
      : new PaystackProvider(config.PAYSTACK_SECRET_KEY!, config.PAYSTACK_BASE_URL, config.PAYSTACK_DVA_PREFERRED_BANK);
  return {
    db: createDb(),
    config,
    log,
    auth: new SupabaseAuthProvider(config.SUPABASE_URL!, config.SUPABASE_ANON_KEY!, config.SUPABASE_SERVICE_ROLE_KEY!, config.SUPABASE_JWT_SECRET),
    kycProviders,
    payments,
    email: config.RESEND_API_KEY ? new ResendEmailProvider(config.RESEND_API_KEY, config.EMAIL_FROM) : new LogEmailProvider((o, m) => log.warn(o, m)),
    cipher: new FieldCipher(config.DATA_ENCRYPTION_KEY),
    kickWorker: () => undefined,
  };
}
