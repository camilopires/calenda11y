import { describe, expect, it } from 'vitest';
import { hashPassword, verifyPassword } from '../../src/lib/security/password.ts';

describe('maintenance passwords', () => {
  it('verifies the password it hashed, and nothing else', async () => {
    const stored = await hashPassword('correct horse');
    expect(stored).toMatch(/^scrypt\$131072\$8\$1\$[A-Za-z0-9_-]{22}\$[A-Za-z0-9_-]{43}$/);
    expect(await verifyPassword('correct horse', stored)).toBe(true);
    expect(await verifyPassword('correct hors', stored)).toBe(false);
    expect(await verifyPassword('', stored)).toBe(false);
  });

  it('salts every hash', async () => {
    expect(await hashPassword('same')).not.toBe(await hashPassword('same'));
  });

  it('turns down malformed or weakened hashes without throwing', async () => {
    const stored = await hashPassword('pw');
    const [, , , , salt, hash] = stored.split('$');
    for (const bad of [
      '',
      'nonsense',
      stored.slice(0, -5),
      `bcrypt$131072$8$1$${salt}$${hash}`,
      `scrypt$1024$8$1$${salt}$${hash}`, // a cheaper work factor than ours
      `scrypt$131072$8$1$${salt}`,
      `scrypt$131072$8$1$${salt}$${hash}$extra`,
      `scrypt$abc$8$1$${salt}$${hash}`,
      `scrypt$131072$8$1$!!$${hash}`,
    ]) {
      expect(await verifyPassword('pw', bad), bad).toBe(false);
    }
  });
});
