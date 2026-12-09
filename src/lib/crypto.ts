import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes } from 'node:crypto';

/** AES-256-GCM field encryption for PII at rest (e.g. beneficiary account numbers). */
export class FieldCipher {
  private readonly key: Buffer;
  private readonly hmacKey: Buffer;

  constructor(secret: string) {
    this.key = createHash('sha256').update(`enc:${secret}`).digest();
    this.hmacKey = createHash('sha256').update(`mac:${secret}`).digest();
  }

  encrypt(plain: string): string {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.key, iv);
    const enc = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
    const tag = cipher.getAuthTag();
    return ['v1', iv.toString('base64'), tag.toString('base64'), enc.toString('base64')].join('.');
  }

  decrypt(token: string): string {
    const [v, iv, tag, enc] = token.split('.');
    if (v !== 'v1' || !iv || !tag || !enc) throw new Error('bad ciphertext');
    const decipher = createDecipheriv('aes-256-gcm', this.key, Buffer.from(iv, 'base64'));
    decipher.setAuthTag(Buffer.from(tag, 'base64'));
    return Buffer.concat([decipher.update(Buffer.from(enc, 'base64')), decipher.final()]).toString('utf8');
  }

  /** Keyed hash for identifiers we must compare but never store (BVN/NIN). */
  hash(value: string): string {
    return createHmac('sha256', this.hmacKey).update(value).digest('hex');
  }
}

export function mask(value: string, visible = 4): string {
  if (value.length <= visible) return '*'.repeat(value.length);
  return '*'.repeat(value.length - visible) + value.slice(-visible);
}

export function sha256(input: string): string {
  return createHash('sha256').update(input).digest('hex');
}
