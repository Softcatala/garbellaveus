import { createHmac } from 'crypto';
import {
  createConfirmToken,
  verifyConfirmToken,
  createUnsubscribeToken,
  verifyUnsubscribeToken,
  CONFIRM_TTL_HOURS,
} from './email-token';

describe('email tokens', () => {
  beforeAll(() => {
    process.env.HMAC_SECRET_KEY = 'test-secret-that-is-at-least-32-characters-long';
  });

  it('round-trips a confirmation token, normalising the address', () => {
    const token = createConfirmToken('  Ada@Example.ORG ', 'uuid-1');
    expect(verifyConfirmToken(token)).toEqual({ email: 'ada@example.org', username: 'uuid-1' });
  });

  it('rejects an expired confirmation token', () => {
    const issued = new Date('2026-01-01T00:00:00Z');
    const token = createConfirmToken('a@b.cat', 'u', issued);
    const later = new Date(issued.getTime() + (CONFIRM_TTL_HOURS * 3600 + 1) * 1000);
    expect(verifyConfirmToken(token, later)).toBeNull();
  });

  it('rejects a tampered or foreign-purpose token', () => {
    const token = createConfirmToken('a@b.cat', 'u');
    const [payload, sig] = token.split('.');
    const forged = Buffer.from(JSON.stringify({ purpose: 'email_confirm', email: 'x@y.cat', username: 'u', exp: 9e9 })).toString('base64url');
    expect(verifyConfirmToken(`${forged}.${sig}`)).toBeNull();
    expect(verifyConfirmToken(`${payload}.`)).toBeNull();
    expect(verifyConfirmToken('garbage')).toBeNull();
    // An unsubscribe token must not pass as a confirmation token, nor vice versa.
    expect(verifyConfirmToken(createUnsubscribeToken('a@b.cat'))).toBeNull();
    expect(verifyUnsubscribeToken(token)).toBeNull();
  });

  it('unsubscribe tokens never expire and carry the address', () => {
    expect(verifyUnsubscribeToken(createUnsubscribeToken('A@B.cat'))).toBe('a@b.cat');
    expect(verifyUnsubscribeToken('nope')).toBeNull();
  });

  it('does not reveal the address to someone holding the link', () => {
    for (const token of [createConfirmToken('ada@example.org', 'uuid-1'), createUnsubscribeToken('ada@example.org')]) {
      expect(token.startsWith('v2.')).toBe(true);
      const decoded = Buffer.from(token.slice(3), 'base64url').toString('latin1');
      expect(token + decoded).not.toMatch(/ada|example/);
    }
    // Same address, different token each time (random IV).
    expect(createUnsubscribeToken('a@b.cat')).not.toBe(createUnsubscribeToken('a@b.cat'));
  });

  it('rejects a tampered encrypted token', () => {
    const token = createUnsubscribeToken('a@b.cat');
    const raw = Buffer.from(token.slice(3), 'base64url');
    raw[20] ^= 1;
    expect(verifyUnsubscribeToken(`v2.${raw.toString('base64url')}`)).toBeNull();
    expect(verifyUnsubscribeToken('v2.')).toBeNull();
  });

  it('still accepts v1 (signed, unencrypted) tokens from emails already sent', () => {
    const v1 = (data: object) => {
      const payload = Buffer.from(JSON.stringify(data));
      const sig = createHmac('sha256', process.env.HMAC_SECRET_KEY as string).update(payload).digest();
      return `${payload.toString('base64url')}.${sig.toString('base64url')}`;
    };
    expect(verifyUnsubscribeToken(v1({ purpose: 'email_unsubscribe', email: 'a@b.cat' }))).toBe('a@b.cat');
    const exp = Date.now() / 1000 + 3600;
    expect(verifyConfirmToken(v1({ purpose: 'email_confirm', email: 'a@b.cat', username: 'u', exp }))).toEqual({ email: 'a@b.cat', username: 'u' });
  });

  it('refuses a weak secret', () => {
    const saved = process.env.HMAC_SECRET_KEY;
    for (const weak of ['change-me', 'short-secret']) {
      process.env.HMAC_SECRET_KEY = weak;
      expect(() => createUnsubscribeToken('a@b.cat')).toThrow(/at least 32/);
    }
    process.env.HMAC_SECRET_KEY = saved;
  });

  it('throws when the secret is missing', () => {
    const saved = process.env.HMAC_SECRET_KEY;
    delete process.env.HMAC_SECRET_KEY;
    expect(() => createUnsubscribeToken('a@b.cat')).toThrow();
    process.env.HMAC_SECRET_KEY = saved;
  });
});
