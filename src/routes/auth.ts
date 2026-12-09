import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { createUserAccount } from '../core/ledger.js';
import { salaryLedgerCode } from '../core/accounts.js';
import { audit } from '../core/audit.js';
import type { Deps } from '../core/deps.js';
import { notify } from '../core/notifications.js';
import { withTx } from '../db.js';
import { badRequest } from '../lib/errors.js';
import { authenticate } from '../http/auth-guard.js';
import { UserOut, userOut } from '../http/presenters.js';
import { errorResponses, Ok, trimmed } from '../http/schemas.js';

const Password = z
  .string()
  .min(8, 'Password must be at least 8 characters')
  .max(72)
  .regex(/[A-Za-z]/, 'Password must contain a letter')
  .regex(/\d/, 'Password must contain a number');

const Session = z.object({
  accessToken: z.string(),
  refreshToken: z.string(),
  expiresIn: z.number().describe('Seconds until the access token expires'),
  tokenType: z.literal('bearer'),
});

const authRateLimit = { max: 10, timeWindow: '1 minute' };
const tag = ['Auth'];

export const authRoutes =
  (deps: Deps): FastifyPluginAsyncZod =>
  async (app) => {
    const verifyRedirect = `${deps.config.FRONTEND_URL}/auth/verified`;
    const resetRedirect = `${deps.config.FRONTEND_URL}/auth/reset-password`;
    const adminEmails = new Set(deps.config.ADMIN_EMAILS.split(',').map((e) => e.trim().toLowerCase()).filter(Boolean));

    app.post(
      '/auth/signup',
      {
        config: { rateLimit: authRateLimit },
        schema: {
          tags: tag,
          summary: 'Create an account',
          description: 'Creates the account and sends a verification email. The user must verify their email before signing in.',
          body: z.object({
            firstName: trimmed(1, 60),
            lastName: trimmed(1, 60),
            email: z.string().trim().toLowerCase().email(),
            password: Password,
            confirmPassword: z.string(),
          }),
          response: { 201: z.object({ user: UserOut, message: z.string() }), ...errorResponses },
        },
      },
      async (req, reply) => {
        const b = req.body;
        if (b.password !== b.confirmPassword) throw badRequest('PASSWORD_MISMATCH', 'Passwords do not match');
        const created = await deps.auth.signUp({
          email: b.email,
          password: b.password,
          redirectTo: verifyRedirect,
          metadata: { first_name: b.firstName, last_name: b.lastName },
        });
        const user = await withTx(deps.db, async (tx) => {
          const u = await tx.user.upsert({
            where: { authId: created.authId },
            update: {},
            create: {
              authId: created.authId,
              email: b.email,
              firstName: b.firstName,
              lastName: b.lastName,
              emailVerified: created.emailVerified,
              role: adminEmails.has(b.email) ? 'ADMIN' : 'USER',
            },
          });
          const exists = await tx.ledgerAccount.findUnique({ where: { code: salaryLedgerCode(u.id) } });
          if (!exists) await createUserAccount(tx, { userId: u.id, type: 'USER_SALARY', code: salaryLedgerCode(u.id), name: `${u.email} salary` });
          await audit(tx, { actorId: u.id, actorRole: 'USER', action: 'USER_SIGNED_UP', targetType: 'user', targetId: u.id, ip: req.ip });
          await notify(tx, {
            userId: u.id,
            type: 'WELCOME',
            title: 'Welcome to PaySplit',
            body: 'Your account is created. Verify your email, complete your profile and identity check, then set up wallets, beneficiaries and split rules.',
            dedupeKey: `welcome:${u.id}`,
            email: true,
          });
          return u;
        });
        deps.kickWorker();
        reply.status(201);
        return { user: userOut(user, deps.config), message: 'Check your email for a verification link.' };
      },
    );

    app.post(
      '/auth/resend-verification',
      {
        config: { rateLimit: { max: 3, timeWindow: '10 minutes' } },
        schema: { tags: tag, summary: 'Resend the verification email', body: z.object({ email: z.string().trim().toLowerCase().email() }), response: { 200: Ok, ...errorResponses } },
      },
      async (req) => {
        await deps.auth.resendVerification(req.body.email, verifyRedirect);
        return { ok: true as const };
      },
    );

    app.post(
      '/auth/verify-email',
      {
        config: { rateLimit: authRateLimit },
        schema: {
          tags: tag,
          summary: 'Confirm an email address',
          description: 'Use the token_hash from the verification link (if your email template sends one to the frontend). The default Supabase link verifies directly and needs no call.',
          body: z.object({ tokenHash: z.string().min(10) }),
          response: { 200: Ok, ...errorResponses },
        },
      },
      async (req) => {
        const id = await deps.auth.verifyEmail(req.body.tokenHash);
        await deps.db.user.updateMany({ where: { authId: id.authId }, data: { emailVerified: true } });
        return { ok: true as const };
      },
    );

    app.post(
      '/auth/signin',
      {
        config: { rateLimit: authRateLimit },
        schema: {
          tags: tag,
          summary: 'Sign in with email and password',
          body: z.object({ email: z.string().trim().toLowerCase().email(), password: z.string().min(1).max(72) }),
          response: { 200: z.object({ session: Session, user: UserOut }), ...errorResponses },
        },
      },
      async (req) => {
        const { session, identity } = await deps.auth.signIn(req.body);
        const existing = await deps.db.user.findUnique({ where: { authId: identity.authId } });
        if (!existing) throw badRequest('ACCOUNT_NOT_FOUND', 'Account not found');
        const user = await deps.db.user.update({
          where: { id: existing.id },
          data: { lastLoginAt: new Date(), emailVerified: existing.emailVerified || identity.emailVerified },
        });
        await audit(deps.db, { actorId: user.id, actorRole: user.role, action: 'USER_SIGNED_IN', targetType: 'user', targetId: user.id, ip: req.ip, metadata: { userAgent: req.headers['user-agent'] ?? null } });
        await notify(deps.db, {
          userId: user.id,
          type: 'SECURITY_LOGIN',
          title: 'New sign-in',
          body: `A new sign-in to your account at ${new Date().toISOString()}. If this was not you, reset your password now.`,
          dedupeKey: `login:${user.id}:${Math.floor(Date.now() / 60_000)}`,
          email: false,
        });
        return { session, user: userOut(user, deps.config) };
      },
    );

    app.post(
      '/auth/refresh',
      {
        config: { rateLimit: { max: 30, timeWindow: '1 minute' } },
        schema: { tags: tag, summary: 'Exchange a refresh token for a new session', body: z.object({ refreshToken: z.string().min(10) }), response: { 200: z.object({ session: Session }), ...errorResponses } },
      },
      async (req) => {
        const { session } = await deps.auth.refresh(req.body.refreshToken);
        return { session };
      },
    );

    app.post(
      '/auth/signout',
      { preHandler: authenticate(deps), schema: { tags: tag, summary: 'Sign out and revoke the session', security: [{ bearerAuth: [] }], response: { 200: Ok, ...errorResponses } } },
      async (req) => {
        await deps.auth.signOut(req.accessToken!);
        await audit(deps.db, { actorId: req.user!.id, actorRole: req.user!.role, action: 'USER_SIGNED_OUT', ip: req.ip });
        return { ok: true as const };
      },
    );

    app.post(
      '/auth/password/forgot',
      {
        config: { rateLimit: { max: 5, timeWindow: '15 minutes' } },
        schema: {
          tags: tag,
          summary: 'Send a password reset email',
          description: 'Always returns ok (does not reveal whether the email is registered).',
          body: z.object({ email: z.string().trim().toLowerCase().email() }),
          response: { 200: Ok, ...errorResponses },
        },
      },
      async (req) => {
        await deps.auth.sendPasswordReset(req.body.email, resetRedirect);
        return { ok: true as const };
      },
    );

    app.post(
      '/auth/password/reset',
      {
        config: { rateLimit: { max: 5, timeWindow: '15 minutes' } },
        schema: {
          tags: tag,
          summary: 'Set a new password using the reset link token',
          description:
            'The reset email redirects to FRONTEND_URL/auth/reset-password. Send either the access_token from the URL fragment (tokenType=access_token) or the token_hash query parameter (tokenType=token_hash).',
          body: z.object({ recoveryToken: z.string().min(10), tokenType: z.enum(['access_token', 'token_hash']).default('access_token'), newPassword: Password }),
          response: { 200: Ok, ...errorResponses },
        },
      },
      async (req) => {
        const id = await deps.auth.resetPassword(req.body);
        const user = await deps.db.user.findUnique({ where: { authId: id.authId } });
        await audit(deps.db, { actorId: user?.id ?? null, actorRole: 'USER', action: 'PASSWORD_RESET', ip: req.ip });
        return { ok: true as const };
      },
    );

    app.post(
      '/auth/password/change',
      {
        preHandler: authenticate(deps),
        config: { rateLimit: { max: 5, timeWindow: '15 minutes' } },
        schema: {
          tags: tag,
          summary: 'Change password (re-authenticates with the current password)',
          security: [{ bearerAuth: [] }],
          body: z.object({ currentPassword: z.string().min(1), newPassword: Password }),
          response: { 200: Ok, ...errorResponses },
        },
      },
      async (req) => {
        const user = req.user!;
        await deps.auth.signIn({ email: user.email, password: req.body.currentPassword }); // sensitive change needs re-authentication
        await deps.auth.changePassword(user.authId, req.body.newPassword);
        await audit(deps.db, { actorId: user.id, actorRole: user.role, action: 'PASSWORD_CHANGED', ip: req.ip });
        return { ok: true as const };
      },
    );
  };
