/**
 * Password hashing for the maintenance password, with scrypt. Stored as
 * `scrypt$N$r$p$salt$hash` (salt and hash base64url).
 */
import { randomBytes, scrypt as scryptCb, timingSafeEqual, type ScryptOptions } from 'node:crypto';

const N = 131_072; // 2^17
const R = 8;
const P = 1;
const KEY_BYTES = 32;
const SALT_BYTES = 16;
// scrypt needs about 128 * N * r bytes; allow that with room to spare.
const MAXMEM = 256 * 1024 * 1024;

function scrypt(password: string, salt: Buffer, options: ScryptOptions): Promise<Buffer> {
  return new Promise((resolve, reject) =>
    scryptCb(password.normalize('NFC'), salt, KEY_BYTES, options, (err, key) => (err ? reject(err) : resolve(key))),
  );
}

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(SALT_BYTES);
  const key = await scrypt(password, salt, { N, r: R, p: P, maxmem: MAXMEM });
  return `scrypt$${N}$${R}$${P}$${salt.toString('base64url')}$${key.toString('base64url')}`;
}

const STORED = /^scrypt\$(\d+)\$(\d+)\$(\d+)\$([A-Za-z0-9_-]{22})\$([A-Za-z0-9_-]{43})$/;

/**
 * True only for the password the stored hash was made from. A malformed or
 * weakened hash is false; a failure to run scrypt throws, so it isn't
 * mistaken for a wrong password.
 */
export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const m = STORED.exec(stored);
  // Only our own parameters: a stored hash can't lower the work factor.
  if (!m || Number(m[1]) !== N || Number(m[2]) !== R || Number(m[3]) !== P) return false;
  const key = await scrypt(password, Buffer.from(m[4]!, 'base64url'), { N, r: R, p: P, maxmem: MAXMEM });
  const expected = Buffer.from(m[5]!, 'base64url');
  return expected.length === key.length && timingSafeEqual(key, expected);
}
