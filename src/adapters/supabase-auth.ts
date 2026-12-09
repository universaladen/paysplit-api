/**
 * Supabase Auth adapter. Supabase owns credentials, email verification, password reset and
 * refresh-token rotation; PaySplit never stores passwords. Access tokens are verified
 * locally (JWKS for asymmetric keys, or the project's HS256 JWT secret).
 */
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { createRemoteJWKSet, jwtVerify, type JWTPayload } from 'jose';
import { AppError, unauthorized } from '../lib/errors.js';
import type { AuthIdentity, AuthProvider, AuthSession } from '../ports/index.js';

export class SupabaseAuthProvider implements AuthProvider {
  readonly name = 'supabase';
  private readonly anon: SupabaseClient;
  private readonly admin: SupabaseClient;
  private readonly jwks: ReturnType<typeof createRemoteJWKSet>;
  private readonly hsSecret: Uint8Array | null;

  constructor(
    private readonly url: string,
    anonKey: string,
    serviceRoleKey: string,
    jwtSecret?: string,
  ) {
    const opts = { auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false } };
    this.anon = createClient(url, anonKey, opts);
    this.admin = createClient(url, serviceRoleKey, opts);
    this.jwks = createRemoteJWKSet(new URL(`${url}/auth/v1/.well-known/jwks.json`));
    this.hsSecret = jwtSecret ? new TextEncoder().encode(jwtSecret) : null;
  }

  private fail(err: { message: string; status?: number; code?: string } | null): never {
    const msg = err?.message ?? 'Authentication failed';
    if (/email not confirmed/i.test(msg)) throw new AppError(403, 'EMAIL_NOT_VERIFIED', 'Verify your email address before signing in');
    if (/invalid login credentials/i.test(msg)) throw new AppError(401, 'INVALID_CREDENTIALS', 'Email or password is incorrect');
    if (/already registered|already been registered|user already exists/i.test(msg)) throw new AppError(409, 'EMAIL_TAKEN', 'An account with this email already exists');
    if (/rate limit|too many/i.test(msg)) throw new AppError(429, 'RATE_LIMITED', 'Too many attempts, try again later');
    if (/password/i.test(msg)) throw new AppError(400, 'WEAK_PASSWORD', msg);
    if (/expired|invalid.*token|otp/i.test(msg)) throw new AppError(400, 'INVALID_OR_EXPIRED_TOKEN', 'The link or code is invalid or has expired');
    throw new AppError(err?.status && err.status < 500 ? 400 : 502, 'AUTH_PROVIDER_ERROR', msg);
  }

  private toSession(s: { access_token: string; refresh_token: string; expires_in: number }): AuthSession {
    return { accessToken: s.access_token, refreshToken: s.refresh_token, expiresIn: s.expires_in, tokenType: 'bearer' };
  }

  private toIdentity(u: { id: string; email?: string; email_confirmed_at?: string | null }): AuthIdentity {
    return { authId: u.id, email: (u.email ?? '').toLowerCase(), emailVerified: !!u.email_confirmed_at };
  }

  async signUp(input: { email: string; password: string; redirectTo: string; metadata: Record<string, string> }) {
    const { data, error } = await this.anon.auth.signUp({
      email: input.email,
      password: input.password,
      options: { emailRedirectTo: input.redirectTo, data: input.metadata },
    });
    if (error || !data.user) this.fail(error);
    // Supabase returns a user with no identities when the email is already registered.
    if (data.user.identities && data.user.identities.length === 0) throw new AppError(409, 'EMAIL_TAKEN', 'An account with this email already exists');
    return { authId: data.user.id, emailVerified: !!data.user.email_confirmed_at };
  }

  async signIn(input: { email: string; password: string }) {
    const { data, error } = await this.anon.auth.signInWithPassword(input);
    if (error || !data.session || !data.user) this.fail(error);
    return { session: this.toSession(data.session), identity: this.toIdentity(data.user) };
  }

  async refresh(refreshToken: string) {
    const { data, error } = await this.anon.auth.refreshSession({ refresh_token: refreshToken });
    if (error || !data.session || !data.user) throw unauthorized('Session expired, sign in again');
    return { session: this.toSession(data.session), identity: this.toIdentity(data.user) };
  }

  async signOut(accessToken: string) {
    // Revokes all refresh tokens for this session.
    await this.admin.auth.admin.signOut(accessToken, 'global');
  }

  async resendVerification(email: string, redirectTo: string) {
    const { error } = await this.anon.auth.resend({ type: 'signup', email, options: { emailRedirectTo: redirectTo } });
    if (error) this.fail(error);
  }

  async verifyEmail(tokenHash: string) {
    const { data, error } = await this.anon.auth.verifyOtp({ token_hash: tokenHash, type: 'email' });
    if (error || !data.user) this.fail(error);
    return this.toIdentity(data.user);
  }

  async sendPasswordReset(email: string, redirectTo: string) {
    const { error } = await this.anon.auth.resetPasswordForEmail(email, { redirectTo });
    // Do not reveal whether the email exists; only surface rate limiting.
    if (error && /rate limit|too many/i.test(error.message)) this.fail(error);
  }

  async resetPassword(input: { recoveryToken: string; tokenType: 'access_token' | 'token_hash'; newPassword: string }) {
    let userId: string;
    let identity: AuthIdentity;
    if (input.tokenType === 'token_hash') {
      const { data, error } = await this.anon.auth.verifyOtp({ token_hash: input.recoveryToken, type: 'recovery' });
      if (error || !data.user) this.fail(error);
      userId = data.user.id;
      identity = this.toIdentity(data.user);
    } else {
      const { data, error } = await this.admin.auth.getUser(input.recoveryToken);
      if (error || !data.user) this.fail(error);
      userId = data.user.id;
      identity = this.toIdentity(data.user);
    }
    const { error } = await this.admin.auth.admin.updateUserById(userId, { password: input.newPassword });
    if (error) this.fail(error);
    await this.admin.auth.admin.signOut(input.recoveryToken, 'global').catch(() => undefined);
    return identity;
  }

  async changePassword(authId: string, newPassword: string) {
    const { error } = await this.admin.auth.admin.updateUserById(authId, { password: newPassword });
    if (error) this.fail(error);
  }

  async verifyAccessToken(token: string): Promise<AuthIdentity> {
    let payload: JWTPayload;
    try {
      payload = (await jwtVerify(token, this.jwks, { issuer: `${this.url}/auth/v1` })).payload;
    } catch {
      if (!this.hsSecret) throw unauthorized('Invalid or expired token');
      try {
        payload = (await jwtVerify(token, this.hsSecret, { issuer: `${this.url}/auth/v1` })).payload;
      } catch {
        throw unauthorized('Invalid or expired token');
      }
    }
    if (payload.role !== 'authenticated' || !payload.sub) throw unauthorized('Invalid token');
    const meta = (payload.user_metadata ?? {}) as Record<string, unknown>;
    return {
      authId: payload.sub,
      email: String(payload.email ?? '').toLowerCase(),
      // Supabase sets user_metadata.email_verified once the signup email is confirmed.
      emailVerified: meta.email_verified === true,
    };
  }
}
