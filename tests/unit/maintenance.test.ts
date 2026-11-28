import { describe, expect, it, vi } from 'vitest';
import {
  checkPasswordAttempt,
  createMaintenanceReader,
  passCookieValue,
  passCookieValid,
  safeReturnPath,
  skipsMaintenance,
} from '../../src/lib/maintenance.ts';

describe('which paths skip maintenance', () => {
  it.each([
    '/admin',
    '/admin/',
    '/admin/login',
    '/admin/auth/callback',
    '/api/cron/tick',
    '/api/resend/webhook',
    '/api/stripe/webhook',
    '/api/unsubscribe',
    '/api/sponsor/portal',
    '/subscribe/confirm',
    '/subscribe/manage',
    '/subscribe/unsubscribe',
    '/subscribe/unsubscribed',
    '/sponsor/manage',
    '/sponsor/profile',
    '/sponsor/portal',
    '/sponsor/thanks',
    '/settings',
    '/feeds/all.ics',
    '/feeds/events.rss',
    '/events/lisbon-meetup.ics',
    '/_astro/BaseLayout.css',
    '/favicon.svg',
    '/maintenance',
  ])('%s keeps working', (path) => {
    expect(skipsMaintenance(path)).toBe(true);
  });

  it.each([
    '/',
    '/calendar',
    '/submit',
    '/subscribe',
    '/subscribe/email',
    '/sponsor',
    '/about',
    '/events/lisbon-meetup',
    '/events/x.ics/more',
    '/admin-x',
    '/adminx/login',
    '/feedsx',
    '/settings/x',
    '/maintenance/x',
    '/api/cron',
    '/api/test/stripe',
    '/_astrox/a.js',
  ])('%s shows the maintenance page', (path) => {
    expect(skipsMaintenance(path)).toBe(false);
  });
});

describe('where to go after the password', () => {
  it.each([
    ['/calendar?from=2026-12-01', '/calendar?from=2026-12-01'],
    ['/', '/'],
    [null, '/'],
    ['', '/'],
    ['https://evil.example/', '/'],
    ['//evil.example/', '/'],
    ['/\\evil.example', '/'],
    ['\\\\evil.example', '/'],
    ['/ok\nLocation: x', '/'],
    ['calendar', '/'],
    ['/maintenance', '/'],
    ['/maintenance?next=/', '/'],
    [`/${'a'.repeat(2100)}`, '/'],
  ])('%j goes to %s', (next, expected) => {
    expect(safeReturnPath(next)).toBe(expected);
  });
});

describe('the maintenance pass cookie', () => {
  const hash = 'scrypt$131072$8$1$salt$hash';
  const now = Date.parse('2026-11-28T12:00:00Z');

  it('is valid for the password it was made for, until it expires', () => {
    const value = passCookieValue(hash, now);
    expect(passCookieValid(value, hash, now + 1000)).toBe(true);
    expect(passCookieValid(value, hash, now + 31 * 86_400_000)).toBe(false);
  });

  it('stops working when the password changes', () => {
    expect(passCookieValid(passCookieValue(hash, now), `${hash}2`, now)).toBe(false);
  });

  it('turns down tampered or malformed values', () => {
    const value = passCookieValue(hash, now);
    const [exp, sig] = value.split('.');
    for (const bad of [
      undefined,
      '',
      'x',
      `${Number(exp) + 1}.${sig}`,
      `${exp}.${sig!.slice(0, -1)}`,
      `${exp}.${sig}x`,
      `1e20.${sig}`,
      `-1.${sig}`,
      `${exp}.${sig}.more`,
    ]) {
      expect(passCookieValid(bad, hash, now), String(bad)).toBe(false);
    }
  });
});

describe('reading the maintenance setting', () => {
  type Row = { maintenance: boolean; maintenance_password_hash: string | null };

  it('caches the setting for the time given', async () => {
    let t = 0;
    const load = vi.fn(async (): Promise<Row> => ({ maintenance: true, maintenance_password_hash: 'h' }));
    const read = createMaintenanceReader(load, 10_000, () => t);
    expect(await read()).toEqual({ on: true, hash: 'h' });
    t = 9_999;
    await read();
    expect(load).toHaveBeenCalledTimes(1);
    t = 10_000;
    await read();
    expect(load).toHaveBeenCalledTimes(2);
  });

  it('a cleared cache is read again, and an earlier read in flight does not refill it', async () => {
    let resolveFirst!: (v: Row) => void;
    const load = vi
      .fn<() => Promise<Row | null>>()
      .mockImplementationOnce(() => new Promise<Row>((r) => (resolveFirst = r)))
      .mockResolvedValue({ maintenance: true, maintenance_password_hash: 'new' });
    const read = createMaintenanceReader(load, 10_000, () => 0);
    const first = read();
    read.clear();
    resolveFirst({ maintenance: false, maintenance_password_hash: null });
    expect(await first).toEqual({ on: false, hash: null });
    expect(await read()).toEqual({ on: true, hash: 'new' });
  });

  it('stays open, and logs, when the setting cannot be read or is missing', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const failing = createMaintenanceReader(
      async () => {
        throw new Error('db down');
      },
      10_000,
      () => 0,
    );
    expect(await failing()).toEqual({ on: false, hash: null });
    const missing = createMaintenanceReader(
      async () => null,
      10_000,
      () => 0,
    );
    expect(await missing()).toEqual({ on: false, hash: null });
    expect(error).toHaveBeenCalledTimes(2);
    error.mockRestore();
  });

  it('shares one read between requests that arrive together, so an older answer never wins', async () => {
    const resolvers: Array<(v: Row) => void> = [];
    const load = vi.fn(() => new Promise<Row>((r) => resolvers.push(r)));
    const read = createMaintenanceReader(load, 10_000, () => 0);
    const a = read();
    const b = read();
    expect(load).toHaveBeenCalledTimes(1);
    resolvers[0]!({ maintenance: true, maintenance_password_hash: 'h' });
    expect(await a).toEqual({ on: true, hash: 'h' });
    expect(await b).toEqual({ on: true, hash: 'h' });
  });

  it('gives up on a read that takes too long, and stays open', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const read = createMaintenanceReader(() => new Promise<Row>(() => {}), 10_000, Date.now, 20);
    expect(await read()).toEqual({ on: false, hash: null });
    expect(error).toHaveBeenCalled();
    error.mockRestore();
  });

  it('is never "on" without a password', async () => {
    const read = createMaintenanceReader(
      async () => ({ maintenance: true, maintenance_password_hash: null }),
      0,
      () => 0,
    );
    expect(await read()).toEqual({ on: false, hash: null });
  });
});

describe('a password attempt', () => {
  const verify = async (p: string) => p === 'right';
  const allowed = async () => true;

  it('is checked only when the rate limit allows it', async () => {
    expect(await checkPasswordAttempt('right', 'h', allowed, verify)).toBe('ok');
    expect(await checkPasswordAttempt('nope', 'h', allowed, verify)).toBe('wrong');
    expect(await checkPasswordAttempt('', 'h', allowed, verify)).toBe('blank');
    expect(await checkPasswordAttempt('right', 'h', async () => false, verify)).toBe('busy');
  });

  it('is not called wrong when the password cannot be checked', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const outcome = await checkPasswordAttempt('right', 'h', allowed, async () => {
      throw new Error('out of memory');
    });
    expect(outcome).toBe('unavailable');
    error.mockRestore();
  });

  it('is neither allowed nor called wrong when the rate limit cannot be checked', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const check = vi.fn(verify);
    const outcome = await checkPasswordAttempt(
      'right',
      'h',
      async () => {
        throw new Error('db down');
      },
      check,
    );
    expect(outcome).toBe('unavailable');
    expect(check).not.toHaveBeenCalled();
    expect(error).toHaveBeenCalled();
    error.mockRestore();
  });
});
