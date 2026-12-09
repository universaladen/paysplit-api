import { DojahKycProvider } from './adapters/dojah.js';
import { PaystackProvider } from './adapters/paystack.js';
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
  required(config, ['SUPABASE_URL', 'SUPABASE_ANON_KEY', 'SUPABASE_SERVICE_ROLE_KEY', 'PAYSTACK_SECRET_KEY', 'DOJAH_APP_ID', 'DOJAH_SECRET_KEY']);
  return {
    db: createDb(),
    config,
    log,
    auth: new SupabaseAuthProvider(config.SUPABASE_URL!, config.SUPABASE_ANON_KEY!, config.SUPABASE_SERVICE_ROLE_KEY!, config.SUPABASE_JWT_SECRET),
    kycProviders: [new DojahKycProvider(config.DOJAH_BASE_URL, config.DOJAH_APP_ID!, config.DOJAH_SECRET_KEY!)],
    payments: new PaystackProvider(config.PAYSTACK_SECRET_KEY!, config.PAYSTACK_BASE_URL, config.PAYSTACK_DVA_PREFERRED_BANK),
    email: config.RESEND_API_KEY ? new ResendEmailProvider(config.RESEND_API_KEY, config.EMAIL_FROM) : new LogEmailProvider((o, m) => log.warn(o, m)),
    cipher: new FieldCipher(config.DATA_ENCRYPTION_KEY),
    kickWorker: () => undefined,
  };
}
