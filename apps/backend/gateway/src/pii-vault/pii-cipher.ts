import { createCipheriv, createDecipheriv, createHmac, hkdfSync, randomBytes } from 'node:crypto';

/**
 * The vault's cryptography (§8.2). From the one PII_VAULT_KEY it derives
 * two independent keys with HKDF, so neither use weakens the other:
 * - an AES-256-GCM key that encrypts each value, with a fresh random
 *   96-bit IV per value and the value's Redis key as additional
 *   authenticated data: a ciphertext copied to another team's or scope's
 *   key fails to decrypt;
 * - an HMAC-SHA256 key that names tokens. The same value in the same team
 *   and scope always gets the same token (the model can still tell two
 *   numbers apart, and repeat one), while a token reveals nothing about the
 *   value and cannot be computed without the key.
 */
const ENCRYPT_INFO = 'tomato/pii-vault/encrypt/v1';
const TOKEN_INFO = 'tomato/pii-vault/token/v1';
const IV_BYTES = 12;
const TAG_BYTES = 16;
/** Version prefix of a stored ciphertext, so the format can change later. */
const FORMAT = 'v1';

export class PiiCipher {
  private readonly encryptKey: Buffer;
  private readonly tokenKey: Buffer;

  constructor(masterKey: Buffer) {
    if (masterKey.length !== 32) throw new Error('PII vault key must be exactly 32 bytes');
    const derive = (info: string) =>
      Buffer.from(hkdfSync('sha256', masterKey, Buffer.alloc(0), info, 32));
    this.encryptKey = derive(ENCRYPT_INFO);
    this.tokenKey = derive(TOKEN_INFO);
  }

  /** PII_VAULT_KEY is base64 of 32 random bytes (`openssl rand -base64 32`). */
  static fromBase64(key: string): PiiCipher {
    return new PiiCipher(Buffer.from(key, 'base64'));
  }

  /**
   * 64 hex characters naming a value within a team and scope. The parts
   * are JSON-encoded together, so no two different inputs can collide by
   * concatenation ("a:b" + "c" vs "a" + "b:c").
   */
  fingerprint(teamId: string, scope: string, type: string, canonical: string): string {
    return createHmac('sha256', this.tokenKey)
      .update(JSON.stringify([teamId, scope, type, canonical]))
      .digest('hex');
  }

  /** `v1.<iv>.<ciphertext+tag>`, base64url, bound to `aad`. */
  encrypt(plaintext: string, aad: string): string {
    const iv = randomBytes(IV_BYTES);
    const cipher = createCipheriv('aes-256-gcm', this.encryptKey, iv);
    cipher.setAAD(Buffer.from(aad, 'utf8'));
    const body = Buffer.concat([
      cipher.update(plaintext, 'utf8'),
      cipher.final(),
      cipher.getAuthTag(),
    ]);
    return `${FORMAT}.${iv.toString('base64url')}.${body.toString('base64url')}`;
  }

  /** undefined when the payload is malformed, tampered with, or bound to another key. */
  decrypt(payload: string, aad: string): string | undefined {
    const [format, ivText, bodyText, extra] = payload.split('.');
    if (format !== FORMAT || !ivText || !bodyText || extra !== undefined) return undefined;
    const iv = Buffer.from(ivText, 'base64url');
    const body = Buffer.from(bodyText, 'base64url');
    if (iv.length !== IV_BYTES || body.length < TAG_BYTES) return undefined;
    try {
      const decipher = createDecipheriv('aes-256-gcm', this.encryptKey, iv);
      decipher.setAAD(Buffer.from(aad, 'utf8'));
      decipher.setAuthTag(body.subarray(body.length - TAG_BYTES));
      return Buffer.concat([
        decipher.update(body.subarray(0, body.length - TAG_BYTES)),
        decipher.final(),
      ]).toString('utf8');
    } catch {
      return undefined; // authentication failed
    }
  }
}
