/**
 * Emails to admins about the problems the admin banner shows.
 */
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { runProblemAlerts, runProblemAlertsWithin } from '../../src/lib/admin/problemAlerts.ts';
import { problems, type Problem } from '../../src/lib/admin/health.ts';
import { service } from './helpers.ts';

const db = service();
const tag = `problems${Date.now()}`;
const admin = `admin-${tag}@example.test`;
let current: Problem[] = [];
const deps = { admins: async () => [admin], problems: async () => current };
const problem = (key: string): Problem => ({ key, message: `${key} broke.`, href: '/admin/jobs', linkText: 'See' });

const emails = async () =>
  (await db.from('email_outbox').select('subject, text_body').eq('to_email', admin).order('created_at')).data ?? [];
const notices = async () =>
  (await db.from('admin_problem_notices').select('key, last_emailed_at').order('key')).data ?? [];

async function reset() {
  await db.from('admin_problem_notices').delete().neq('key', '');
  await db.from('problem_alert_lease').update({ holder: null, lease_until: '-infinity' }).eq('id', true);
  await db.from('email_outbox').delete().eq('to_email', admin);
}

beforeEach(reset);
afterAll(reset);

describe('problem alerts', () => {
  it('email a new problem once, remind a day later, and forget it once fixed', async () => {
    current = [problem('jobs-failed')];
    await runProblemAlerts(deps);
    expect(await emails()).toHaveLength(1);
    expect((await emails())[0]!.text_body).toContain('jobs-failed broke.\n  New');

    await runProblemAlerts(deps);
    expect(await emails()).toHaveLength(1);

    await db
      .from('admin_problem_notices')
      .update({ last_emailed_at: new Date(Date.now() - 25 * 3_600_000).toISOString() })
      .eq('key', 'jobs-failed');
    await runProblemAlerts(deps);
    expect(await emails()).toHaveLength(2);
    expect((await emails())[1]!.text_body).toContain('jobs-failed broke.\n  Still happening');

    current = [];
    await runProblemAlerts(deps);
    expect(await notices()).toEqual([]);
    expect(await emails()).toHaveLength(2);
  });

  it('send one email when two runs overlap', async () => {
    current = [problem('outbox-failed')];
    const results = await Promise.all([runProblemAlerts(deps), runProblemAlerts(deps)]);
    expect(results.filter((r) => r === 'skipped')).toHaveLength(1);
    expect(await emails()).toHaveLength(1);
  });

  it("keep a problem new while there's no admin to email", async () => {
    current = [problem('import-failed')];
    await runProblemAlerts({ ...deps, admins: async () => [] });
    expect(await notices()).toEqual([{ key: 'import-failed', last_emailed_at: null }]);
    await runProblemAlerts(deps);
    expect((await emails())[0]!.text_body).toContain('import-failed broke.\n  New');
  });

  it('mark nothing as emailed when an admin cannot be looked up, and free the lease', async () => {
    current = [problem('cleanup-stale')];
    const down = async (): Promise<string[]> => {
      throw new Error('auth is down');
    };
    await expect(runProblemAlerts({ ...deps, admins: down })).rejects.toThrow('auth is down');
    expect(await notices()).toEqual([]);
    expect(await runProblemAlerts(deps)).toBe('done');
    expect(await emails()).toHaveLength(1);
  });

  it('give up waiting after the deadline, so the jobs still run', async () => {
    const stalled = { ...deps, problems: () => new Promise<Problem[]>(() => undefined) };
    expect(await runProblemAlertsWithin(50, stalled)).toBe('timed out');
  });

  it('give every real check a key', async () => {
    for (const p of await problems()) expect(p.key).toMatch(/^[a-z0-9:-]{1,100}$/);
  });
});
