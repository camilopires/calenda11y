/** Suggesting a correction and deciding on it, through the same code the pages use. */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  approveCorrection,
  closeAsAlreadyCorrect,
  correctionStates,
  declineCorrection,
  getCorrection,
  type CorrectionReport,
} from '../../src/lib/admin/corrections.ts';
import { getEventBySlug } from '../../src/lib/events/query.ts';
import { makeCorrection, pickRecord, sectionKeys, type Correction } from '../../src/lib/forms/correction.ts';
import { recordToForm, type EventFormValues } from '../../src/lib/forms/event.ts';
import { createReport } from '../../src/lib/forms/report.ts';
import { LIMITS } from '../../src/lib/security/ratelimit.ts';
import { randomToken } from '../../src/lib/security/tokens.ts';
import { service } from './helpers.ts';

const db = service();
const tag = `corr${Date.now()}`;
let adminId = '';
let n = 0;

/** An event as an import leaves it: no organiser, website, type or city, and times with odd seconds. */
async function importedEvent(fields: Record<string, unknown> = {}) {
  const slug = `${tag}-${++n}`;
  const { data, error } = await db
    .from('events')
    .insert({
      slug,
      title: `${tag} event ${n}`,
      summary: 'Short talks.',
      timezone: 'Europe/Lisbon',
      format: 'in_person',
      country_code: 'PT',
      starts_at: '2031-12-03T18:30:45.123Z',
      ends_at: '2031-12-03T20:30:59Z',
      status: 'approved',
      ...fields,
    })
    .select('id')
    .single();
  if (error) throw error;
  return { id: data.id as string, slug };
}

/** Sends a correction as the report page does, and reads it back as the admin page does. */
async function suggest(slug: string, changes: Partial<EventFormValues>, email = `r${++n}-${tag}@example.test`) {
  const event = (await getEventBySlug(slug))!;
  const saved = pickRecord(event);
  const correction = makeCorrection(saved, { ...recordToForm(saved), ...changes })!;
  const values = { reason: 'wrong_details', details: 'Private note', email };
  expect(await createReport(event, values, `${tag}-${randomToken(8)}`, correction)).toBe('created');
  const { data } = await db
    .from('event_reports')
    .select('id')
    .eq('event_id', event.id)
    .order('created_at', { ascending: false })
    .limit(1)
    .single();
  return { email, r: (await getCorrection(data!.id)) as CorrectionReport & { correction: Correction } };
}

const row = async (id: string) =>
  (await db.from('events').select('*').eq('id', id).single()).data! as Record<string, unknown>;
const DERIVED = ['version', 'sequence', 'updated_at', 'search', 'start_instant', 'end_instant'];
const without = (r: Record<string, unknown>, keys: string[]) =>
  Object.fromEntries(Object.entries(r).filter(([k]) => ![...DERIVED, ...keys].includes(k)));
const mailTo = async (to: string) =>
  (await db.from('email_outbox').select('subject, text_body').eq('to_email', to).eq('kind', 'correction_decided'))
    .data!;

beforeAll(async () => {
  const created = await db.auth.admin.createUser({ email: `admin-${tag}@example.test`, email_confirm: true });
  if (created.error) throw created.error;
  adminId = created.data.user!.id;
});

afterAll(async () => {
  await db.from('rate_limits').delete().like('bucket', `${LIMITS.reportAckPerRecipient.name}:%`);
  await db.from('email_outbox').delete().like('to_email', `%${tag}%`);
  await db.from('email_outbox').delete().like('subject', `%${tag}%`);
  await db.from('events').delete().like('slug', `${tag}%`);
  await db.auth.admin.deleteUser(adminId);
});

describe('approving', () => {
  it('corrects an incomplete import, leaving every other value exactly as it was', async () => {
    const { id, slug } = await importedEvent();
    const before = await row(id);
    const { r, email } = await suggest(slug, { title: `${tag} better name` });
    expect([...correctionStates(r.correction, r.detail)]).toEqual([['title', 'open']]);
    const result = await approveCorrection(r, adminId, ['title'], r.detail.event.version, false);
    expect(result).toEqual({ status: 'done', outcome: 'approved' });
    const after = await row(id);
    expect(after.title).toBe(`${tag} better name`);
    expect(without(after, ['title'])).toEqual(without(before, ['title']));
    const [mail] = await mailTo(email);
    expect(mail!.subject).toBe(`Your correction is live: ${tag} better name`);
    expect(mail!.text_body).not.toContain('Private note');
  });

  it('saves only the ticked changes', async () => {
    const { id, slug } = await importedEvent();
    const { r, email } = await suggest(slug, { summary: 'Longer talks.', price: 'paid', city: 'Porto' });
    const result = await approveCorrection(r, adminId, ['where', 'price'], r.detail.event.version, false);
    expect(result).toEqual({ status: 'done', outcome: 'partly_approved' });
    expect(await row(id)).toMatchObject({ summary: 'Short talks.', price: 'paid', city: 'Porto' });
    expect((await mailTo(email))[0]!.text_body).toContain('We changed: Where, Price. We left the rest as it was.');
  });

  it('can save every section', async () => {
    const { id, slug } = await importedEvent();
    const { r } = await suggest(slug, {
      title: `${tag} all`,
      summary: 'All.',
      description: 'More.',
      lang: 'pt',
      organiser: 'Org',
      url: 'https://example.org/all',
      timing: 'all_day',
      start_date: '2031-12-05',
      end_date: '2031-12-06',
      timezone: 'Europe/London',
      format: 'hybrid',
      country: 'GB',
      city: 'London',
      venue: 'Hall',
      types: ['talk'],
      topics: ['law'],
      price: 'paid',
      access: ['captions', 'quiet_room'],
      access_notes: 'Lift.',
      cfp_url: 'https://example.org/cfp',
      cfp_closes_on: '2031-11-20',
    });
    expect(r.correction.sections).toEqual(sectionKeys);
    const result = await approveCorrection(r, adminId, sectionKeys, r.detail.event.version, false);
    expect(result).toEqual({ status: 'done', outcome: 'approved' });
    expect(await row(id)).toMatchObject({
      title: `${tag} all`,
      lang: 'pt',
      all_day: true,
      start_date: '2031-12-05',
      end_date: '2031-12-07',
      starts_at: null,
      timezone: 'Europe/London',
      format: 'hybrid',
      country_code: 'GB',
      venue: 'Hall',
      types: ['talk'],
      topics: ['law'],
      captions: true,
      quiet_room: true,
      step_free: false,
      access_notes: 'Lift.',
      cfp_closes_on: '2031-11-20',
    });
  });

  it('refuses, saving nothing, when a date would put the call for speakers after the event', async () => {
    const { id, slug } = await importedEvent();
    const { r } = await suggest(slug, { start_date: '2031-11-10', end_date: '2031-11-10' });
    await db.from('events').update({ cfp_url: 'https://example.org/cfp', cfp_closes_on: '2031-11-20' }).eq('id', id);
    const now = (await getCorrection(r.report.id)) as typeof r;
    const result = await approveCorrection(now, adminId, ['when'], now.detail.event.version, false);
    expect(result).toMatchObject({ status: 'invalid', errors: { cfp_closes_on: expect.any(String) } });
    expect((await getCorrection(r.report.id))!.report.resolved_at).toBeNull();
  });

  it('notices an edit made since the correction, and one made since the admin opened it', async () => {
    const { id, slug } = await importedEvent();
    const { r } = await suggest(slug, { title: 'Theirs', price: 'paid' });
    await db
      .from('events')
      .update({ title: `${tag} edited` })
      .eq('id', id);
    const now = (await getCorrection(r.report.id)) as typeof r;
    expect([...correctionStates(now.correction, now.detail)]).toEqual([
      ['title', 'stale'],
      ['price', 'open'],
    ]);
    // Opened before that edit:
    expect(await approveCorrection(r, adminId, ['title'], r.detail.event.version, false)).toEqual({
      status: 'version_conflict',
    });
    expect(await approveCorrection(now, adminId, ['title'], r.detail.event.version, false)).toEqual({
      status: 'version_conflict',
    });
    expect((await row(id)).title).toBe(`${tag} edited`);
  });

  it('leaves out what already matches, and still counts the rest as approved in full', async () => {
    const { id, slug } = await importedEvent();
    const { r } = await suggest(slug, { price: 'paid', city: 'Porto' });
    await db.from('events').update({ price: 'paid' }).eq('id', id);
    const now = (await getCorrection(r.report.id)) as typeof r;
    const version = now.detail.event.version;
    expect(await approveCorrection(now, adminId, ['price'], version, false)).toEqual({ status: 'none_chosen' });
    expect(await approveCorrection(now, adminId, ['price', 'where'], version, false)).toEqual({
      status: 'done',
      outcome: 'approved',
    });
  });

  it('tells the person who added the event only when asked', async () => {
    for (const ask of [true, false]) {
      const { id, slug } = await importedEvent();
      const to = `owner-${ask}-${tag}@example.test`;
      await db.from('events_private').insert({ event_id: id, submitter_email: to });
      const { r } = await suggest(slug, { price: 'paid' });
      await approveCorrection(r, adminId, ['price'], r.detail.event.version, ask);
      const { data } = await db.from('email_outbox').select('text_body').eq('to_email', to);
      expect(data).toHaveLength(ask ? 1 : 0);
      if (ask) expect(data![0]!.text_body).toContain('We changed: Price.');
    }
  });

  it("doesn't say it's live when the event is off the site", async () => {
    const { id, slug } = await importedEvent({ types: ['talk'] });
    const { r, email } = await suggest(slug, { price: 'paid' });
    await db.from('events').update({ status: 'pending' }).eq('id', id);
    const now = (await getCorrection(r.report.id)) as typeof r;
    await approveCorrection(now, adminId, ['price'], now.detail.event.version, false);
    expect((await mailTo(email))[0]!.subject).toMatch(/^We have dealt with your report/);
  });
});

describe('not changing the event', () => {
  it('declines with a reason, and emails no one who left no address', async () => {
    const { id, slug } = await importedEvent();
    const a = await suggest(slug, { price: 'paid' });
    expect(await declineCorrection(a.r, adminId, 'It is free.')).toBe('done');
    expect((await mailTo(a.email))[0]!.text_body).toContain('It is free.');
    expect(await declineCorrection(a.r, adminId, 'Again')).toBe('already_resolved');
    const b = await suggest(slug, { price: 'paid' }, '');
    expect(await declineCorrection(b.r, adminId, '')).toBe('done');
    expect((await row(id)).price).toBe('free');
  });

  it('closes as already correct only while it is', async () => {
    const { id, slug } = await importedEvent();
    const { r } = await suggest(slug, { price: 'paid' });
    expect(await closeAsAlreadyCorrect(r, adminId, r.detail.event.version)).toBe('version_conflict');
    await db.from('events').update({ price: 'paid' }).eq('id', id);
    const now = (await getCorrection(r.report.id))!;
    expect(await closeAsAlreadyCorrect(now, adminId, now.detail.event.version)).toBe('done');
    expect((await getCorrection(r.report.id))!.report.outcome).toBe('already_correct');
  });

  it('can still decline a correction that cannot be read', async () => {
    const { slug } = await importedEvent();
    const { r } = await suggest(slug, { price: 'paid' });
    await db
      .from('event_reports')
      .update({ correction: { odd: true } })
      .eq('id', r.report.id);
    const broken = (await getCorrection(r.report.id))!;
    expect(broken.correction).toBeNull();
    expect(await declineCorrection(broken, adminId, '')).toBe('done');
  });
});

describe('getCorrection', () => {
  it('finds only reports with a correction', async () => {
    const { slug } = await importedEvent();
    const event = (await getEventBySlug(slug))!;
    await createReport(event, { reason: 'spam', details: '', email: '' }, `${tag}-${randomToken(8)}`);
    const { data } = await db.from('event_reports').select('id').eq('event_id', event.id).single();
    expect(await getCorrection(data!.id)).toBeNull();
    expect(await getCorrection('nope')).toBeNull();
    expect(await getCorrection(crypto.randomUUID())).toBeNull();
  });
});
