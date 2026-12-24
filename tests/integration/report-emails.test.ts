/**
 * Emails to people who report a problem with an event: a receipt, and a
 * second email when an admin has dealt with it.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createSubmission } from '../../src/lib/forms/submissions.ts';
import { createReport, resolveReport } from '../../src/lib/forms/report.ts';
import { EMPTY_EVENT_FORM, validateEvent } from '../../src/lib/forms/event.ts';
import { LIMITS, allow } from '../../src/lib/security/ratelimit.ts';
import { randomToken } from '../../src/lib/security/tokens.ts';
import { service } from './helpers.ts';

const db = service();
const tag = `reportmail${Date.now()}`;
const adminEmail = `admin-${tag}@example.test`;
let adminId = '';
let event: { id: string; title: string; slug: string; lang: string };

const outbox = async (kind: string, to: string) =>
  (await db.from('email_outbox').select('dedupe_key, subject, text_body').eq('kind', kind).eq('to_email', to)).data ??
  [];

const report = async (email: string) => {
  const nonce = `${tag}-${randomToken(8)}`;
  expect(await createReport(event, { reason: 'wrong_details', details: 'Private note', email }, nonce)).toBe('created');
  const { data } = await db
    .from('event_reports')
    .select('id, receipt_sent')
    .eq('event_id', event.id)
    .order('created_at', { ascending: false })
    .limit(1)
    .single();
  return data!;
};

beforeAll(async () => {
  const created = await db.auth.admin.createUser({ email: adminEmail, email_confirm: true });
  if (created.error) throw created.error;
  adminId = created.data.user!.id;
  const r = validateEvent(
    {
      ...EMPTY_EVENT_FORM,
      title: `${tag} event`,
      summary: 'Short talks.',
      organiser: 'A11y Lisboa',
      url: 'https://example.org/lisbon',
      timing: 'timed',
      start_date: '2031-12-03',
      start_time: '18:30',
      end_time: '20:30',
      timezone: 'Europe/Lisbon',
      format: 'online',
      price: 'free',
      types: ['meetup'],
    },
    { now: new Date('2031-11-01T12:00:00Z') },
  );
  if (!r.ok) throw new Error(JSON.stringify(r.errors));
  await createSubmission(r.record, { email: `submitter-${tag}@example.test`, name: '' }, 'verified', `${tag}-s`);
  const { data } = await db.from('events').select('id, title, slug, lang').eq('title', `${tag} event`).single();
  event = data!;
});

afterAll(async () => {
  await db.from('rate_limits').delete().like('bucket', `${LIMITS.reportAckPerRecipient.name}:%`);
  await db.from('email_outbox').delete().like('to_email', `%${tag}%`);
  await db.from('email_outbox').delete().like('dedupe_key', `%${tag}%`);
  await db.from('events').delete().eq('id', event.id);
  await db.auth.admin.deleteUser(adminId);
});

describe('the receipt', () => {
  it('is queued when the reporter leaves an email, without what they wrote', async () => {
    const to = `reporter-${tag}@example.test`;
    const r = await report(to);
    expect(r.receipt_sent).toBe(true);
    const mail = await outbox('report_received', to);
    expect(mail).toHaveLength(1);
    expect(mail[0]!.text_body).not.toContain('Private note');
  });

  it('is not queued without an email', async () => {
    const r = await report('');
    expect(r.receipt_sent).toBe(false);
  });

  it('stops once an address reaches its daily limit; every report is still saved', async () => {
    const to = `flooded-${tag}@example.test`;
    const ack = LIMITS.reportAckPerRecipient;
    // Leave room for one more.
    for (let i = 1; i < ack.limit; i++) await allow(ack, `report:${to}`);
    const rows = [];
    for (let i = 0; i < 2; i++) rows.push(await report(to));
    expect(rows.map((r) => r.receipt_sent)).toEqual([true, false]);
    expect(await outbox('report_received', to)).toHaveLength(1);
  });
});

describe('resolving a report', () => {
  it('emails the reporter once, even after reopening, resolving again and the outbox being cleaned up', async () => {
    const to = `resolved-${tag}@example.test`;
    const r = await report(to);
    expect(await resolveReport(r.id, adminId)).toBe(true);
    expect(await outbox('report_resolved', to)).toHaveLength(1);

    await db.from('event_reports').update({ resolved_at: null, resolved_by: null }).eq('id', r.id);
    await db.from('email_outbox').delete().eq('kind', 'report_resolved').eq('to_email', to);
    expect(await resolveReport(r.id, adminId)).toBe(true);
    expect(await outbox('report_resolved', to)).toHaveLength(0);
  });

  it('says it resolved the report even with no one to email, and only once', async () => {
    const r = await report('');
    expect(await resolveReport(r.id, adminId)).toBe(true);
    expect(await resolveReport(r.id, adminId)).toBe(false);
    const { data } = await db.from('event_reports').select('resolved_at, resolved_by').eq('id', r.id).single();
    expect(data!.resolved_at).not.toBeNull();
    expect(data!.resolved_by).toBe(adminId);
  });

  it('sends no follow-up to an address that got no receipt', async () => {
    const to = `flooded-${tag}@example.test`;
    const { data } = await db
      .from('event_reports')
      .select('id')
      .eq('reporter_email', to)
      .eq('receipt_sent', false)
      .single();
    expect(await resolveReport(data!.id, adminId)).toBe(true);
    expect(await outbox('report_resolved', to)).toHaveLength(0);
  });
});
