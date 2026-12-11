import { createCipheriv, createDecipheriv, createHmac, randomBytes, timingSafeEqual } from 'crypto';

// Stateless tokens: the confirmation token carries everything needed to create
// the subscription, so nothing is stored until the link is clicked, and the
// unsubscribe token has no expiry (an old email must keep working).
//
// Tokens are "v2." + base64url(iv | AES-256-GCM ciphertext | tag), keyed from
// HMAC_SECRET_KEY. They are encrypted, not just signed, because they travel in
// URLs (query strings end up in proxy access logs and traces): a v1 token was
// base64url(JSON).base64url(hmac), which anyone holding the link could decode
// to read the address. v1 tokens are still accepted so that links in emails
// already sent keep working; nothing creates them any more.

export const CONFIRM_TTL_HOURS = 24;

const V2_PREFIX = 'v2.';
const IV_BYTES = 12;
const TAG_BYTES = 16;
const MIN_SECRET_LENGTH = 32;

const b64 = (buf: Buffer) => buf.toString('base64url');

function secret(): string {
  const value = process.env.HMAC_SECRET_KEY;
  if (!value) throw new Error('HMAC_SECRET_KEY is not configured');
  if (value.length < MIN_SECRET_LENGTH || value === 'change-me') {
    throw new Error(`HMAC_SECRET_KEY must be a random string of at least ${MIN_SECRET_LENGTH} characters`);
  }
  return value;
}

function encryptionKey(): Buffer {
  // Derived rather than reused directly, so the same secret never serves as both
  // an HMAC key (v1) and an AES key.
  return createHmac('sha256', secret()).update('garbellaveus-token-encryption-v2').digest();
}

function seal(data: object): string {
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv('aes-256-gcm', encryptionKey(), iv);
  const body = Buffer.concat([cipher.update(JSON.stringify(data), 'utf8'), cipher.final()]);
  return V2_PREFIX + b64(Buffer.concat([iv, body, cipher.getAuthTag()]));
}

// Returns the decoded payload of a valid v2 or v1 token, or null.
function open(token: string): Record<string, unknown> | null {
  if (token.startsWith(V2_PREFIX)) {
    const raw = Buffer.from(token.slice(V2_PREFIX.length), 'base64url');
    if (raw.length <= IV_BYTES + TAG_BYTES) return null;
    const decipher = createDecipheriv('aes-256-gcm', encryptionKey(), raw.subarray(0, IV_BYTES));
    decipher.setAuthTag(raw.subarray(raw.length - TAG_BYTES));
    const plain = Buffer.concat([decipher.update(raw.subarray(IV_BYTES, raw.length - TAG_BYTES)), decipher.final()]);
    return JSON.parse(plain.toString('utf8'));
  }
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const payload = Buffer.from(parts[0], 'base64url');
  const signature = Buffer.from(parts[1], 'base64url');
  const expected = createHmac('sha256', secret()).update(payload).digest();
  if (expected.length !== signature.length || !timingSafeEqual(expected, signature)) return null;
  return JSON.parse(payload.toString('utf8'));
}

export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

export interface ConfirmPayload {
  email: string;
  username: string;
}

export function createConfirmToken(email: string, username: string, now = new Date()): string {
  return seal({
    purpose: 'email_confirm',
    email: normalizeEmail(email),
    username,
    exp: now.getTime() / 1000 + CONFIRM_TTL_HOURS * 3600,
  });
}

export function verifyConfirmToken(token: string, now = new Date()): ConfirmPayload | null {
  try {
    const data = open(token);
    if (!data || data.purpose !== 'email_confirm' || typeof data.exp !== 'number' || now.getTime() / 1000 > data.exp) return null;
    if (typeof data.email !== 'string' || typeof data.username !== 'string') return null;
    return { email: data.email, username: data.username };
  } catch {
    return null;
  }
}

export function createUnsubscribeToken(email: string): string {
  return seal({ purpose: 'email_unsubscribe', email: normalizeEmail(email) });
}

export function verifyUnsubscribeToken(token: string): string | null {
  try {
    const data = open(token);
    if (!data || data.purpose !== 'email_unsubscribe' || typeof data.email !== 'string') return null;
    return data.email;
  } catch {
    return null;
  }
}
