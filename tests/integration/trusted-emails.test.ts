/** Trusted addresses skip the limits and spam checks on events and reports. */
import type { SupabaseClient } from '@supabase/supabase-js';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { EMPTY_EVENT_FORM, validateEvent, type EventRecord } from '../../src/lib/forms/event.ts';
import { createReport } from '../../src/lib/forms/report.ts';
import { createSubmission } from '../../src/lib/forms/submissions.ts';
import { LIMITS, allow, type Limit } from '../../src/lib/security/ratelimit.ts';
import { randomToken } from '../../src/lib/security/tokens.ts';
import { addTrusted, isTrusted, listTrusted, removeTrusted } from '../../src/lib/security/trusted.ts';
import { rest, service, signedInUser } from './helpers.ts';

const db = service();
const tag = `trusted${Date.now()}`;
const adminEmail = `admin-${tag}@example.test`;
const trusted = `agent-${tag}@example.test`;
let adminId = '';

function record(title: string): EventRecord {
  const r = validateEvent(
    {
      ...EMPTY_EVENT_FORM,
      title,
      summary: 'Short talks.',
      organiser: 'A11y Lisboa',
      url: 'https://example.org/lisbon',
      timing: 'all_day',
      start_date: '2031-12-03',
      timezone: 'UTC',
      format: 'online',
      price: 'free',
      types: ['meetup'],
    },
    { now: new Date('2031-11-01T12:00:00Z') },
  );
  if (!r.ok) throw new Error(JSON.stringify(r.errors));
  return r.record;
}

const useUp = async (limit: Limit, key: string) => {
  for (let i = 0; i < limit.limit; i++) await allow(limit, key);
};
const adminHits = async () => {
  const { data } = await db.from('rate_limits').select('hits').like('bucket', `${LIMITS.adminNotifyGlobal.name}:%`);
  return (data ?? []).reduce((n, r) => n + (r.hits as number), 0);
};
const queuedTo = async (kind: string, to: string, label: string) =>
  (
    await db
      .from('email_outbox')
      .select('id')
      .eq('kind', kind)
      .eq('to_email', to)
      .like('dedupe_key', `%${tag}-${label}-%`)
  ).data!.length;
const submit = async (label: string, email: string) => {
  const r = await createSubmission(
    record(`${tag} ${label}`),
    { email, name: '' },
    'unverified',
    `${tag}-${label}-${randomToken(8)}`,
  );
  if (r.status !== 'created') throw new Error(r.status);
  const { data } = await db.from('events').select('id,title,slug,lang,status,flags').eq('id', r.id).single();
  return data!;
};

beforeAll(async () => {
  const created = await db.auth.admin.createUser({ email: adminEmail, email_confirm: true });
  if (created.error) throw created.error;
  adminId = created.data.user!.id;
  await db.from('admins').insert({ user_id: adminId });
  await db.from('rate_limits').delete().like('bucket', `${LIMITS.adminNotifyGlobal.name}:%`);
  await useUp(LIMITS.adminNotifyGlobal, 'admin-notify');
});

afterAll(async () => {
  await db.from('trusted_emails').delete().like('email', `%${tag}%`);
  await db.from('rate_limits').delete().like('bucket', `${LIMITS.adminNotifyGlobal.name}:%`);
  await db.from('email_outbox').delete().like('dedupe_key', `%${tag}%`);
  await db.from('events').delete().like('title', `${tag}%`);
  await db.from('admins').delete().eq('user_id', adminId);
  await db.auth.admin.deleteUser(adminId);
});

describe('the list', () => {
  it('ignores capitals, and adding an address twice is fine', async () => {
    const email = `Twice-${tag}@example.test`;
    expect(await isTrusted(email)).toBe(false);
    expect(await addTrusted(email, adminId)).toBe('added');
    expect(await addTrusted(email.toLowerCase(), adminId)).toBe('already');
    expect(await isTrusted(email.toUpperCase())).toBe(true);
    const list = await listTrusted();
    expect((list as string[]).filter((e) => e.includes(`wice-${tag}`))).toEqual([email]);
    expect(await removeTrusted(email.toLowerCase())).toBe('removed');
    expect(await isTrusted(email)).toBe(false);
    expect(await isTrusted('')).toBe(false);
  });

  it('trusts nobody if the database fails', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const down = {
      from: () => {
        throw new Error('down');
      },
    } as unknown as SupabaseClient;
    expect(await isTrusted(trusted, down)).toBe(false);
    expect(await listTrusted(down)).toBe('error');
    expect(await addTrusted(trusted, adminId, down)).toBe('error');
    expect(await removeTrusted(trusted, down)).toBe('error');
    expect(log).toHaveBeenCalledTimes(4);
    expect(JSON.stringify(log.mock.calls)).not.toContain(trusted);
    log.mockRestore();
  });

  it('is hidden from anon and signed-in users', async () => {
    const { token } = await signedInUser();
    for (const auth of [{}, { token }]) {
      expect([401, 403, 404]).toContain((await rest('trusted_emails?select=*', auth)).status);
      const post = await rest('trusted_emails', {
        ...auth,
        method: 'POST',
        body: JSON.stringify({ email: `sneaky-${tag}@example.test` }),
      });
      expect([401, 403, 404]).toContain(post.status);
    }
  });
});

describe('events and reports from a trusted address', () => {
  it('have no limits and no spam flag, but events still wait for review', async () => {
    await addTrusted(trusted, adminId);
    await useUp(LIMITS.submissionAckPerRecipient, `submit:${trusted}`);
    await useUp(LIMITS.reportAckPerRecipient, `report:${trusted}`);
    const before = await adminHits();

    const event = await submit('event', trusted);
    expect(event).toMatchObject({ status: 'pending', flags: [] });
    expect(await queuedTo('submission_received', trusted, 'event')).toBe(1);
    expect(await queuedTo('admin_new_submission', adminEmail, 'event')).toBe(1);

    await createReport(
      event as { id: string; title: string; slug: string; lang: string },
      { reason: 'spam', details: '', email: trusted },
      `${tag}-report-${randomToken(8)}`,
    );
    expect(await queuedTo('report_received', trusted, 'report')).toBe(1);
    expect(await queuedTo('admin_report', adminEmail, 'report')).toBe(1);
    // They don't use up the notices everyone else shares.
    expect(await adminHits()).toBe(before);
  });

  it('go back to the normal limits once the address is removed', async () => {
    await removeTrusted(trusted);
    expect((await submit('after', trusted)).flags).toContain('captcha_unverified');
    expect(await queuedTo('submission_received', trusted, 'after')).toBe(0);
    expect(await queuedTo('admin_new_submission', adminEmail, 'after')).toBe(0);
  });
});
