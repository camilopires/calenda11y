/** The database side of suggested corrections: one decision each, all or nothing. */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomToken } from '../../src/lib/security/tokens.ts';
import { rest, service } from './helpers.ts';

const db = service();
const tag = `corrdb${Date.now()}`;
let adminId = '';
let n = 0;

const FIELDS =
  'title,summary,description,lang,organiser,url,all_day,starts_at,ends_at,start_date,end_date,timezone,format,' +
  'types,topics,country_code,city,venue,price,captions,sign_language,step_free,quiet_room,hearing_loop,' +
  'remote_attendance,access_notes,cfp_url,cfp_closes_on';

async function newEvent() {
  const { data, error } = await db
    .from('events')
    .insert({
      slug: `${tag}-${++n}`,
      title: `${tag} ${n}`,
      summary: 'Short talks.',
      timezone: 'UTC',
      format: 'online',
      starts_at: '2031-12-03T18:30:00Z',
      ends_at: '2031-12-03T20:30:00Z',
      status: 'approved',
      types: ['meetup'],
    })
    .select(`id, version, ${FIELDS}`)
    .single();
  if (error) throw error;
  const { id, version, ...record } = data as unknown as { id: string; version: number } & Record<string, unknown>;
  return { id, version, record };
}

const createReport = (eventId: string, extra: Record<string, unknown> = {}) =>
  db.rpc('create_report', {
    p_report: { event_id: eventId, reason: 'wrong_details', correction: { any: 'thing' }, ...extra },
    p_nonce: `${tag}-${randomToken(8)}`,
    p_emails: [],
  });

async function correction() {
  const event = await newEvent();
  const { data, error } = await createReport(event.id);
  if (error) throw error;
  return { event, id: data as string };
}

const email = (key: string) => ({
  kind: 'correction',
  dedupe_key: `${tag}:${key}`,
  to_email: `someone-${tag}@example.test`,
  subject: 'S',
  html: 'h',
  text_body: 't',
});
const queued = async (key: string) =>
  (await db.from('email_outbox').select('id').eq('dedupe_key', `${tag}:${key}`)).data!.length;
const row = async (id: string) =>
  (
    await db
      .from('event_reports')
      .select('resolved_at, resolved_by, outcome, decline_reason, resolution_emailed_at, correction')
      .eq('id', id)
      .single()
  ).data!;
const eventNow = async (id: string) =>
  (await db.from('events').select('title, version').eq('id', id).single()).data! as { title: string; version: number };
const decide = (id: string, outcome: string, args: Record<string, unknown> = {}) =>
  db.rpc('decide_correction', { p_id: id, p_admin: adminId, p_outcome: outcome, ...args });

beforeAll(async () => {
  const created = await db.auth.admin.createUser({ email: `admin-${tag}@example.test`, email_confirm: true });
  if (created.error) throw created.error;
  adminId = created.data.user!.id;
});

afterAll(async () => {
  await db.from('email_outbox').delete().like('dedupe_key', `${tag}%`);
  await db.from('events').delete().like('slug', `${tag}%`);
  await db.from('submission_nonces').delete().like('nonce', `${tag}%`);
  await db.auth.admin.deleteUser(adminId);
});

describe('saving a correction', () => {
  it('keeps it with the report, under the id asked for', async () => {
    const event = await newEvent();
    const id = crypto.randomUUID();
    expect((await createReport(event.id, { id })).data).toBe(id);
    expect((await row(id)).correction).toEqual({ any: 'thing' });
  });

  it('still saves a plain report, without one', async () => {
    const event = await newEvent();
    for (const none of [undefined, null]) {
      const { data } = await createReport(event.id, { correction: none });
      expect((await row(data as string)).correction).toBeNull();
    }
  });

  it('refuses one for a reason that has no details to correct', async () => {
    const event = await newEvent();
    expect((await createReport(event.id, { reason: 'spam' })).error?.message).toMatch(/correction_reason/);
  });
});

describe('approving', () => {
  it('saves the event, closes the report and queues both emails', async () => {
    const { event, id } = await correction();
    const { data } = await decide(id, 'partly_approved', {
      p_version: event.version,
      p_record: { ...event.record, title: `${tag} corrected` },
      p_reporter_emails: [email(`${id}:r`)],
      p_submitter_emails: [email(`${id}:s`)],
    });
    expect(data).toBe('done');
    expect(await eventNow(event.id)).toEqual({ title: `${tag} corrected`, version: event.version + 1 });
    const r = await row(id);
    expect(r).toMatchObject({ outcome: 'partly_approved', resolved_by: adminId, decline_reason: null });
    expect(r.resolved_at).not.toBeNull();
    expect([await queued(`${id}:r`), await queued(`${id}:s`)]).toEqual([1, 1]);
  });

  it('changes nothing if the event has changed since', async () => {
    const { event, id } = await correction();
    const { data } = await decide(id, 'approved', {
      p_version: event.version - 1,
      p_record: { ...event.record, title: 'Lost' },
      p_reporter_emails: [email(`${id}:r`)],
      p_submitter_emails: [email(`${id}:s`)],
    });
    expect(data).toBe('version_conflict');
    expect((await eventNow(event.id)).version).toBe(event.version);
    expect((await row(id)).resolved_at).toBeNull();
    expect([await queued(`${id}:r`), await queued(`${id}:s`)]).toEqual([0, 0]);
  });

  it('happens once when two admins approve at the same moment', async () => {
    const { event, id } = await correction();
    const go = (title: string) =>
      decide(id, 'approved', { p_version: event.version, p_record: { ...event.record, title } });
    const results = await Promise.all([go(`${tag} A`), go(`${tag} B`)]);
    expect(results.map((r) => r.data).sort()).toEqual(['already_resolved', 'done']);
    expect((await eventNow(event.id)).version).toBe(event.version + 1);
  });

  it('rolls everything back if an email cannot be queued', async () => {
    const { event, id } = await correction();
    const { error } = await decide(id, 'approved', {
      p_version: event.version,
      p_record: { ...event.record, title: 'Lost' },
      p_reporter_emails: [{ ...email(`${id}:r`), to_email: null }],
    });
    expect(error).not.toBeNull();
    expect((await eventNow(event.id)).version).toBe(event.version);
    expect((await row(id)).resolved_at).toBeNull();
  });

  it('needs the details and the version', async () => {
    const { event, id } = await correction();
    expect((await decide(id, 'approved', { p_version: event.version })).error).not.toBeNull();
    expect((await decide(id, 'approved', { p_record: event.record })).error).not.toBeNull();
  });
});

describe('closing without a change', () => {
  it('already correct leaves the event alone, and checks its version', async () => {
    const { event, id } = await correction();
    expect((await decide(id, 'already_correct', { p_version: event.version - 1 })).data).toBe('version_conflict');
    expect((await decide(id, 'already_correct')).data).toBe('version_conflict');
    expect((await row(id)).resolved_at).toBeNull();
    expect((await decide(id, 'already_correct', { p_version: event.version })).data).toBe('done');
    expect((await row(id)).outcome).toBe('already_correct');
    expect((await eventNow(event.id)).version).toBe(event.version);
  });

  it('declining keeps the reason, if there is one', async () => {
    const a = await correction();
    expect((await decide(a.id, 'declined', { p_reason: 'The date is right.' })).data).toBe('done');
    expect(await row(a.id)).toMatchObject({ outcome: 'declined', decline_reason: 'The date is right.' });
    expect((await eventNow(a.event.id)).version).toBe(a.event.version);
    const b = await correction();
    await decide(b.id, 'declined', { p_reason: '' });
    expect(await row(b.id)).toMatchObject({ outcome: 'declined', decline_reason: null });
  });

  it('refuses an unknown outcome, and a report that is not a correction', async () => {
    const { event, id } = await correction();
    expect((await decide(id, 'maybe')).error).not.toBeNull();
    expect((await row(id)).resolved_at).toBeNull();
    const plain = (await createReport(event.id, { correction: null })).data as string;
    expect((await decide(plain, 'declined')).error?.message).toBe('not_found');
  });
});

describe('the older ways to close and reopen a report', () => {
  it("can't mark a correction as dealt with", async () => {
    const { id } = await correction();
    const { error } = await db.rpc('resolve_report', { p_id: id, p_admin: adminId });
    expect(error?.message).toBe('is_correction');
    const direct = await db.from('event_reports').update({ resolved_at: new Date().toISOString() }).eq('id', id);
    expect(direct.error?.message).toMatch(/event_reports_outcome/);
  });

  it("can't reopen an approved one, even with a direct update", async () => {
    for (const outcome of ['approved', 'partly_approved']) {
      const { event, id } = await correction();
      await decide(id, outcome, { p_version: event.version, p_record: event.record });
      expect((await db.rpc('reopen_report', { p_id: id })).data).toBe(false);
      const direct = await db.from('event_reports').update({ resolved_at: null, resolved_by: null }).eq('id', id);
      expect(direct.error?.message).toMatch(/event_reports_outcome/);
      expect((await row(id)).outcome).toBe(outcome);
    }
  });

  it('can reopen a declined one, and the reporter is still emailed only once', async () => {
    const { id } = await correction();
    await decide(id, 'declined', { p_reason: 'No.', p_reporter_emails: [email(`${id}:1`)] });
    expect((await db.rpc('reopen_report', { p_id: id })).data).toBe(true);
    expect(await row(id)).toMatchObject({ resolved_at: null, resolved_by: null, outcome: null, decline_reason: null });
    expect((await decide(id, 'declined', { p_reporter_emails: [email(`${id}:2`)] })).data).toBe('done');
    expect([await queued(`${id}:1`), await queued(`${id}:2`)]).toEqual([1, 0]);
  });

  it('can reopen a plain report', async () => {
    const event = await newEvent();
    const id = (await createReport(event.id, { correction: null })).data as string;
    await db.rpc('resolve_report', { p_id: id, p_admin: adminId });
    expect((await db.rpc('reopen_report', { p_id: id })).data).toBe(true);
    expect((await row(id)).resolved_at).toBeNull();
  });
});

describe('access', () => {
  it.each(['decide_correction', 'reopen_report'])('anon cannot call %s', async (fn) => {
    const res = await rest(`rpc/${fn}`, { method: 'POST', body: JSON.stringify({ p_id: crypto.randomUUID() }) });
    expect([401, 403, 404]).toContain(res.status);
  });
});

describe('cleanup', () => {
  it('deletes reports 90 days after they were dealt with, and never open ones', async () => {
    const day = 86_400_000;
    const ago = (days: number) => new Date(Date.now() - days * day).toISOString();
    const event = await newEvent();
    const add = async (fields: Record<string, unknown>) =>
      (
        await db
          .from('event_reports')
          .insert({ event_id: event.id, reason: 'wrong_details', ...fields })
          .select('id')
          .single()
      ).data!.id as string;
    const old = await add({ created_at: ago(200), resolved_at: ago(91) });
    const oldCorrection = await add({ resolved_at: ago(91), correction: {}, outcome: 'approved' });
    const recent = await add({ created_at: ago(200), resolved_at: ago(89) });
    const open = await add({ created_at: ago(400) });
    expect((await db.rpc('run_cleanup')).error).toBeNull();
    const left = (await db.from('event_reports').select('id').eq('event_id', event.id)).data!.map((r) => r.id);
    expect(left.sort()).toEqual([recent, open].sort());
    expect(left).not.toContain(old);
    expect(left).not.toContain(oldCorrection);
  });
});
