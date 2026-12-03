import { createCipheriv, createDecipheriv, randomBytes, scrypt, scryptSync, timingSafeEqual } from 'node:crypto';
import { sha256Hex, timingSafeEqualString } from '@hivemagnus/hive-common/secrets';
import { loadEnv } from '../config/env.js';

// scrypt is deliberately slow and synchronous. Provider secrets are decrypted on
// every inference request, so the derived key is kept for the current secret
// instead of blocking the event loop once per provider per request.
let derivedKey: { secret: string; key: Buffer } | undefined;

function getEncryptionKey(): Buffer {
  const secret = loadEnv().HIVE_ROUTER_SECRET;
  if (derivedKey?.secret !== secret) {
    derivedKey = { secret, key: scryptSync(secret, 'hive-router-envelope', 32) };
  }
  return derivedKey.key;
}

export function hashValue(value: string): string {
  const salt = randomBytes(16).toString('hex');
  const derived = scryptSync(value, salt, 64).toString('hex');
  return `${salt}:${derived}`;
}

export function generateOpenAiStyleApiKey(): string {
  const random = randomBytes(36).toString('base64url');
  return `sk-${random}`;
}

export function verifyHash(value: string, stored: string): boolean {
  const [salt, hash] = stored.split(':');
  if (!salt || !hash) {
    return false;
  }

  const derived = scryptSync(value, salt, 64);
  const expected = Buffer.from(hash, 'hex');
  return derived.length === expected.length && timingSafeEqual(derived, expected);
}

/** `verifyHash` with the derivation on the thread pool, for request paths. */
export async function verifyHashAsync(value: string, stored: string): Promise<boolean> {
  const [salt, hash] = stored.split(':');
  if (!salt || !hash) {
    return false;
  }

  const derived = await new Promise<Buffer>((resolve, reject) => {
    scrypt(value, salt, 64, (error, key) => (error ? reject(error) : resolve(key)));
  });
  const expected = Buffer.from(hash, 'hex');
  return derived.length === expected.length && timingSafeEqual(derived, expected);
}

/** Constant-time string equality (the suite's shared helper); different lengths are unequal. */
export function safeEqualText(left: string, right: string): boolean {
  return timingSafeEqualString(left, right);
}

export function encryptText(plainText: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', getEncryptionKey(), iv);
  const encrypted = Buffer.concat([cipher.update(plainText, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${iv.toString('hex')}:${tag.toString('hex')}:${encrypted.toString('hex')}`;
}

export function decryptText(cipherText: string): string {
  const [ivHex, tagHex, payloadHex] = cipherText.split(':');
  if (!ivHex || !tagHex || !payloadHex) {
    throw new Error('Invalid encrypted payload');
  }

  const decipher = createDecipheriv('aes-256-gcm', getEncryptionKey(), Buffer.from(ivHex, 'hex'));
  decipher.setAuthTag(Buffer.from(tagHex, 'hex'));
  const decrypted = Buffer.concat([decipher.update(Buffer.from(payloadHex, 'hex')), decipher.final()]);
  return decrypted.toString('utf8');
}

/** Fixed width, so the mask does not give the secret's length away. */
const MASK = '********';

/**
 * A secret for display: enough of its ends to recognise it, never more than a quarter of it.
 * Nothing of a secret shorter than 16 characters is shown; from 16 the last characters, and
 * from 20 some of the first, up to four at each end for 32 characters or more.
 */
export function maskSecret(value: string | null | undefined): string | null {
  if (!value) {
    return null;
  }

  const shown = value.length < 16 ? 0 : Math.min(8, Math.floor(value.length / 4));
  const tail = Math.min(4, shown);
  const head = shown - tail;
  return `${value.slice(0, head)}${MASK}${tail > 0 ? value.slice(-tail) : ''}`;
}

/** SHA-256 of the UTF-8 text as lowercase hex (the suite's shared helper). */
export function digestText(value: string): string {
  return sha256Hex(value);
}
