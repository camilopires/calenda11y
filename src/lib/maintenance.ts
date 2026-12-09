/**
 * Maintenance mode. While it's on, visitors without the password see one
 * "down for maintenance" page (src/pages/maintenance.astro, shown by the
 * middleware). Admins switch it on and set the password in Admin → Settings.
 */
import { db } from './db.ts';
import { env } from './env.ts';
import { unwrapMaybe } from './result.ts';
import { hmac, safeEqual } from './security/tokens.ts';

export const MAINTENANCE_COOKIE = 'maintenance_pass';
// Long, and renewed on every visit, so it never runs out while someone is
// filling in a form (WCAG 2.2.5).
export const PASS_DAYS = 30;
const PASS_MS = PASS_DAYS * 86_400_000;
// How long one server instance trusts what it last read. Turning maintenance
// on, or changing the password, reaches every instance within this time.
const CACHE_MS = 10_000;

export interface MaintenanceState {
  on: boolean;
  hash: string | null;
}
type Row = { maintenance: boolean; maintenance_password_hash: string | null };

const OPEN: MaintenanceState = { on: false, hash: null };

/**
 * Reads the setting through `load`, cached for `ttlMs`. Requests that miss
 * the cache together share one read, so an older answer can't replace a
 * newer one. If the setting can't be read in `timeoutMs` (or the row is
 * missing), the site stays open and the error is logged: a database problem
 * never takes the whole site down.
 */
export function createMaintenanceReader(
  load: () => Promise<Row | null>,
  ttlMs: number | (() => number),
  now: () => number = Date.now,
  timeoutMs = 2000,
): (() => Promise<MaintenanceState>) & { clear: () => void } {
  let cached: { state: MaintenanceState; at: number } | null = null;
  let inflight: { generation: number; promise: Promise<MaintenanceState> } | null = null;
  let generation = 0;

  const fetchState = async (started: number): Promise<MaintenanceState> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const row = await Promise.race([
        load(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error(`no answer in ${timeoutMs} ms`)), timeoutMs);
        }),
      ]);
      if (!row) {
        console.error('[maintenance] the site_settings row is missing; the site stays open');
        return OPEN;
      }
      const state =
        row.maintenance && row.maintenance_password_hash ? { on: true, hash: row.maintenance_password_hash } : OPEN;
      // A read that started before clear() mustn't put old state back.
      if (started === generation) cached = { state, at: now() };
      return state;
    } catch (error) {
      console.error('[maintenance] could not read the setting; the site stays open:', error);
      return OPEN;
    } finally {
      clearTimeout(timer);
    }
  };

  const read = () => {
    const ttl = typeof ttlMs === 'function' ? ttlMs() : ttlMs;
    if (cached && now() - cached.at < ttl) return Promise.resolve(cached.state);
    if (inflight && inflight.generation === generation) return inflight.promise;
    const started = generation;
    const promise = fetchState(started).finally(() => {
      if (inflight?.promise === promise) inflight = null;
    });
    inflight = { generation: started, promise };
    return promise;
  };
  return Object.assign(read, {
    clear: () => {
      cached = null;
      generation++;
    },
  });
}

export const maintenanceState = createMaintenanceReader(
  async () =>
    unwrapMaybe(
      await db().from('site_settings').select('maintenance,maintenance_password_hash').eq('id', true).maybeSingle(),
      'supabase',
      'reading maintenance mode',
    ) as Row | null,
  // Tests switch it on and off between requests.
  () => (env().APP_ENV === 'test' ? 0 : CACHE_MS),
);

// Paths that keep working during maintenance: admin, the scheduler and
// webhooks, links people get by email, sponsors managing what they pay,
// display settings, feeds, the site's own files, and robots.txt (a 5xx
// there makes search engines stop crawling the whole site).
const SKIP_EXACT = new Set([
  '/admin',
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
  '/favicon.svg',
  '/robots.txt',
  '/maintenance',
]);
const SKIP_UNDER = ['/admin', '/api/cron', '/feeds', '/_astro'];

export function skipsMaintenance(pathname: string): boolean {
  if (SKIP_EXACT.has(pathname)) return true;
  if (SKIP_UNDER.some((p) => pathname.startsWith(`${p}/`))) return true;
  // One event's calendar file, but not the event page.
  return /^\/events\/[^/]+\.ics$/.test(pathname);
}

/** Where to send someone after the password: a path on this site, never the maintenance page. */
export function safeReturnPath(next: string | null | undefined): string {
  if (!next || next.length > 2000) return '/';
  // A single leading slash, then only printable characters with no backslash.
  if (!/^\/(?![/\\])[\x21-\x7e]*$/.test(next) || next.includes('\\')) return '/';
  if (next === '/maintenance' || next.startsWith('/maintenance?') || next.startsWith('/maintenance/')) return '/';
  return next;
}

/** A pass for this password: `<expiry ms>.<signature>`. Changing the password invalidates it. */
export function passCookieValue(hash: string, now = Date.now()): string {
  const exp = now + PASS_MS;
  return `${exp}.${hmac('maintenance-pass', `${hash}:${exp}`)}`;
}

export function passCookieValid(value: string | undefined, hash: string, now = Date.now()): boolean {
  const m = /^(\d{13})\.([A-Za-z0-9_-]{43})$/.exec(value ?? '');
  if (!m) return false;
  const exp = Number(m[1]);
  if (!Number.isSafeInteger(exp) || exp <= now || exp > now + PASS_MS) return false;
  return safeEqual(m[2]!, hmac('maintenance-pass', `${hash}:${exp}`));
}

export type PasswordOutcome = 'ok' | 'blank' | 'wrong' | 'busy' | 'unavailable';

/**
 * Checks a password attempt. A rate limit or password that can't be checked
 * is "unavailable": the attempt isn't allowed, and isn't called wrong either.
 */
export async function checkPasswordAttempt(
  password: string,
  hash: string,
  allow: () => Promise<boolean>,
  verify: (password: string, hash: string) => Promise<boolean>,
): Promise<PasswordOutcome> {
  let allowed: boolean;
  try {
    allowed = await allow();
  } catch (error) {
    console.error('[maintenance] could not check the rate limit:', error);
    return 'unavailable';
  }
  if (!allowed) return 'busy';
  if (!password) return 'blank';
  try {
    return (await verify(password, hash)) ? 'ok' : 'wrong';
  } catch (error) {
    console.error('[maintenance] could not check the password:', error);
    return 'unavailable';
  }
}
