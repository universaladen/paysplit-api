import { ProviderError } from '../lib/errors.js';

/** fetch with timeout; maps network/5xx/429 to retryable ProviderErrors and 4xx to non-retryable. */
export async function providerFetch<T>(
  provider: string,
  url: string,
  init: RequestInit & { timeoutMs?: number } = {},
): Promise<{ status: number; body: T }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), init.timeoutMs ?? 20_000);
  let res: Response;
  try {
    res = await fetch(url, { ...init, signal: controller.signal });
  } catch (err) {
    const msg = err instanceof Error && err.name === 'AbortError' ? 'request timed out' : `network error: ${(err as Error).message}`;
    throw new ProviderError(provider, msg, true);
  } finally {
    clearTimeout(timer);
  }
  const text = await res.text();
  let body: unknown = text;
  try {
    body = text ? JSON.parse(text) : {};
  } catch {
    /* keep raw text */
  }
  if (res.status >= 500 || res.status === 429) {
    throw new ProviderError(provider, `HTTP ${res.status}: ${extractMessage(body)}`, true, res.status);
  }
  return { status: res.status, body: body as T };
}

export function extractMessage(body: unknown): string {
  if (body && typeof body === 'object') {
    const b = body as Record<string, unknown>;
    return String(b.message ?? b.error ?? b.msg ?? JSON.stringify(b)).slice(0, 300);
  }
  return String(body).slice(0, 300);
}
