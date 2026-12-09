/**
 * Emails admins about the problems the admin banner shows, so a failure is
 * noticed even when nobody signs in. Runs from the cron endpoint, outside the
 * job queue, so a stuck queue is reported too.
 *
 * One email lists every current problem, sent when one is new, and again
 * each day while any lasts. Problems that go away are forgotten quietly; if
 * one comes back, it's new again. Only one run works at a time (a lease), and
 * its outcome and emails are saved together.
 */
import { randomUUID } from 'node:crypto';
import { db } from '../db.ts';
import { addressHash, queued } from '../email/outbox.ts';
import { problemsForAdmins } from '../email/templates.ts';
import { ServiceError, unwrap } from '../result.ts';
import { adminEmails } from './admins.ts';
import { problems, type Problem } from './health.ts';

export const REMIND_AFTER_HOURS = 24;
/** Longer than the cron request; a run cut off by the deadline saves nothing after this. */
const LEASE_SECONDS = 60;
/** The key problems() gives a check that couldn't run. */
const CHECK_FAILED = 'health-check-failed';

export interface NoticeRow {
  key: string;
  last_emailed_at: string | null;
}

export type AlertProblem = Problem & { isNew: boolean };

export interface Decision {
  /** Every current problem, or null when no email is due. */
  email: AlertProblem[] | null;
  /** Every current problem (saved if new). */
  seen: string[];
  /** Those the email covers. */
  emailed: string[];
  /** Those that have gone. */
  removed: string[];
}

export function decide(current: Problem[], stored: NoticeRow[], now: Date, recipients: number): Decision {
  const byKey = new Map<string, Problem>();
  for (const p of current) if (!byKey.has(p.key)) byKey.set(p.key, p);
  const last = new Map(stored.map((r) => [r.key, r.last_emailed_at]));
  const isNew = (key: string) => !last.get(key);
  const due = [...byKey.keys()].some((key) => {
    const at = last.get(key);
    return !at || now.getTime() - new Date(at).getTime() >= REMIND_AFTER_HOURS * 3_600_000;
  });
  const seen = [...byKey.keys()];
  // A check that couldn't run may be hiding a problem that's still there.
  const removed = byKey.has(CHECK_FAILED) ? [] : stored.map((r) => r.key).filter((k) => !byKey.has(k));
  const send = due && recipients > 0;
  return {
    email: send ? [...byKey.values()].map((p) => ({ ...p, isNew: isNew(p.key) })) : null,
    seen,
    emailed: send ? seen : [],
    removed,
  };
}

export interface AlertDeps {
  admins?: () => Promise<string[]>;
  problems?: () => Promise<Problem[]>;
}

/** Returns 'skipped' if another run holds the lease. */
export async function runProblemAlerts({
  // Strict: an admin left out would miss the email, as it counts as sent.
  admins = () => adminEmails({ strict: true }),
  problems: current = problems,
}: AlertDeps = {}): Promise<'done' | 'skipped'> {
  const holder = randomUUID();
  const claimed = unwrap(
    await db().rpc('claim_problem_alerts', { p_holder: holder, p_seconds: LEASE_SECONDS }),
    'supabase',
    'claiming problem alerts',
  ) as boolean;
  if (!claimed) return 'skipped';
  try {
    const stored = unwrap(
      await db().from('admin_problem_notices').select('key, last_emailed_at'),
      'supabase',
      'reading problem notices',
    ) as NoticeRow[];
    const [found, to] = await Promise.all([current(), admins()]);
    const d = decide(found, stored, new Date(), to.length);
    const emails = d.email
      ? to.map((addr) =>
          queued('admin_problems', `problems:${holder}:${addressHash(addr)}`, addr, problemsForAdmins(d.email!)),
        )
      : [];
    const { error } = await db().rpc('record_problem_alerts', {
      p_holder: holder,
      p_seen: d.seen,
      p_emailed: d.emailed,
      p_removed: d.removed,
      p_emails: emails,
    });
    if (error) throw new ServiceError('supabase', `saving problem alerts: ${error.message}`, error.code);
  } catch (err) {
    // Free the lease so the next tick tries again straight away.
    await db().from('problem_alert_lease').update({ lease_until: '-infinity' }).eq('holder', holder);
    throw err;
  }
  return 'done';
}

/**
 * runProblemAlerts, given up on after `ms` so a slow lookup can't use the cron
 * request's time. A run still going saves nothing once its lease runs out.
 */
export async function runProblemAlertsWithin(
  ms: number,
  deps: AlertDeps = {},
): Promise<'done' | 'skipped' | 'timed out'> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<'timed out'>((resolve) => {
    timer = setTimeout(() => resolve('timed out'), ms);
  });
  try {
    return await Promise.race([runProblemAlerts(deps), timeout]);
  } finally {
    clearTimeout(timer);
  }
}
