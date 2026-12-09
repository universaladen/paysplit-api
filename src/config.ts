import { z } from 'zod';

const bool = z
  .string()
  .optional()
  .transform((v) => v === 'true' || v === '1');

const EnvSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().default(3000),
  PUBLIC_BASE_URL: z.string().url().default('http://localhost:3000'),
  FRONTEND_URL: z.string().url().default('http://localhost:5173'),
  CORS_ORIGINS: z.string().default('*'),
  LOG_LEVEL: z.string().default('info'),

  DATABASE_URL: z.string().min(1),

  // Field-level encryption for PII (beneficiary account numbers) and hashing of ID numbers.
  DATA_ENCRYPTION_KEY: z.string().min(32, 'DATA_ENCRYPTION_KEY must be 32+ chars'),

  // Supabase Auth
  SUPABASE_URL: z.string().url().optional(),
  SUPABASE_ANON_KEY: z.string().optional(),
  SUPABASE_SERVICE_ROLE_KEY: z.string().optional(),
  SUPABASE_JWT_SECRET: z.string().optional(),

  // Dojah KYC (Nigeria)
  DOJAH_BASE_URL: z.string().url().default('https://sandbox.dojah.io'),
  DOJAH_APP_ID: z.string().optional(),
  DOJAH_SECRET_KEY: z.string().optional(),

  // Which payment adapter to use: flutterwave | paystack
  PAYMENT_PROVIDER: z.enum(['flutterwave', 'paystack']).default('flutterwave'),

  // Flutterwave payments
  FLW_BASE_URL: z.string().url().default('https://api.flutterwave.com/v3'),
  FLW_SECRET_KEY: z.string().optional(),
  FLW_ENCRYPTION_KEY: z.string().optional(),
  FLW_WEBHOOK_HASH: z.string().optional(),
  FLW_SANDBOX_BVN: z.string().default('12345678901'),
  FLW_TEST_TRANSFER_SUFFIX: z.string().default('_PMCKDU_1'),

  // Paystack payments
  PAYSTACK_BASE_URL: z.string().url().default('https://api.paystack.co'),
  PAYSTACK_SECRET_KEY: z.string().optional(),
  PAYSTACK_DVA_PREFERRED_BANK: z.string().default('test-bank'),

  // Resend email
  RESEND_API_KEY: z.string().optional(),
  EMAIL_FROM: z.string().default('PaySplit <onboarding@resend.dev>'),

  // Comma-separated list of emails that are granted the ADMIN role on sign-up.
  ADMIN_EMAILS: z.string().default(''),

  // Shared secret for the external cron ping (/v1/internal/cron/tick).
  CRON_SECRET: z.string().min(16).optional(),
  RUN_WORKER: bool.default('true'),

  // Tiered limits (kobo). Unverified users (any status other than APPROVED) have a 0 outbound limit.
  LIMIT_VERIFIED_SINGLE_TRANSFER_KOBO: z.coerce.bigint().default(200_000_000n), // NGN 2,000,000
  LIMIT_VERIFIED_DAILY_OUTFLOW_KOBO: z.coerce.bigint().default(500_000_000n), // NGN 5,000,000
});

export type Config = z.infer<typeof EnvSchema>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const parsed = EnvSchema.safeParse(env);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('\n');
    throw new Error(`Invalid environment configuration:\n${issues}`);
  }
  return parsed.data;
}
