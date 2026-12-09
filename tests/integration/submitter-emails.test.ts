/**
 * Emails to the person who added an event when an admin changes it after it
 * was first published.
 */
import { afterAll, describe, expect, it } from 'vitest';
import {
  VersionConflict,
  getAdminEvent,
  moderate,
  saveEventAndNotify,
  type EventDetail,
} from '../../src/lib/admin/events.ts';
import { createSubmission } from '../../src/lib/forms/submissions.ts';
import { EMPTY_EVENT_FORM, validateEvent, type EventFormValues, type EventRecord } from '../../src/lib/forms/event.ts';
import { service } from './helpers.ts';

const db = service();
const tag = `submittermail${Date.now()}`;
const NOW = new Date('2031-11-01T12:00:00Z');

const form = (title: string, o: Partial<EventFormValues> = {}): EventFormValues => ({
  ...EMPTY_EVENT_FORM,
  title,
  summary: 'Short talks.',
  organiser: 'A11y Lisboa',
  url: 'https://example.org/lisbon',
  timing: 'timed',
  start_date: '2031-12-03',
  start_time: '18:30',
  end_time: '20:30',
  timezone: 'Europe/Lisbon',
  format: 'in_person',
  country: 'PT',
  city: 'Lisbon',
  price: 'free',
  types: ['meetup'],
  ...o,
});
const record = (title: string, o: Partial<EventFormValues> = {}): EventRecord => {
  const r = validateEvent(form(title, o), { now: NOW });
  if (!r.ok) throw new Error(JSON.stringify(r.errors));
  return r.record;
};

let n = 0;
/** A submitted event, published once. */
async function published(email: string | null = `submitter-${tag}@example.test`): Promise<EventDetail> {
  const title = `${tag} ${++n}`;
  await createSubmission(
    record(title),
    { email: email ?? `gone-${tag}@example.test`, name: '' },
    'verified',
    `${tag}-${n}`,
  );
  const { data } = await db.from('events').select('id').eq('title', title).single();
  if (!email) await db.from('events_private').delete().eq('event_id', data!.id);
  let d = (await getAdminEvent(data!.id))!;
  await moderate(d, 'approve', d.event.version);
  d = (await getAdminEvent(data!.id))!;
  return d;
}

const mail = async (id: string) =>
  (
    (await db.from('email_outbox').select('kind, dedupe_key, to_email, text_body').like('dedupe_key', `%:${id}:%`))
      .data ?? []
  ).map((m) => m.kind);

afterAll(async () => {
  await db.from('email_outbox').delete().like('to_email', `%${tag}%`);
  await db.from('events').delete().like('title', `${tag}%`);
});

describe('status changes', () => {
  it('email on cancel, restore, unpublish and publishing again', async () => {
    let d = await published();
    const id = d.event.id;
    expect(await mail(id)).toEqual(['event_approved']);
    await moderate(d, 'cancel', d.event.version);
    d = (await getAdminEvent(id))!;
    await moderate(d, 'restore', d.event.version);
    d = (await getAdminEvent(id))!;
    await moderate(d, 'unpublish', d.event.version);
    d = (await getAdminEvent(id))!;
    await moderate(d, 'approve', d.event.version);
    expect((await mail(id)).sort()).toEqual(
      ['event_approved', 'event_cancelled', 'event_republished', 'event_unpublished', 'event_republished'].sort(),
    );
  });

  it('send nothing for an event without a submitter', async () => {
    const d = await published(null);
    await moderate(d, 'cancel', d.event.version);
    expect(await mail(d.event.id)).toEqual([]);
  });
});

describe('edits', () => {
  it('save the edit and email the changed parts together', async () => {
    const d = await published();
    const after = record(d.event.title, { start_time: '19:00' });
    expect(await saveEventAndNotify(d, d.event.version, after, NOW)).toBe('emailed');
    const row = (
      await db
        .from('email_outbox')
        .select('to_email, text_body')
        .eq('kind', 'event_updated')
        .like('dedupe_key', `edit:${d.event.id}:%`)
        .single()
    ).data!;
    expect(row.to_email).toBe(`submitter-${tag}@example.test`);
    expect(row.text_body).toContain('We changed: When.');
    const saved = (await getAdminEvent(d.event.id))!.event;
    expect(saved.version).toBe(d.event.version + 1);
    expect(new Date(saved.starts_at!).toISOString()).toBe(after.starts_at);
  });

  it('saves every field of the form', async () => {
    const d = await published();
    const after = record(`${d.event.title} renamed`, {
      summary: 'Longer talks.',
      description: 'More.',
      organiser: 'Someone else',
      url: 'https://example.org/other',
      start_date: '2031-12-04',
      start_time: '10:00',
      end_time: '11:00',
      timezone: 'Europe/London',
      format: 'hybrid',
      country: 'GB',
      city: 'London',
      venue: 'Hall',
      price: 'paid',
      types: ['talk'],
      topics: ['inclusive_design'],
      access: ['captions', 'quiet_room'],
      access_notes: 'Lift.',
      cfp_url: 'https://example.org/cfp',
      cfp_closes_on: '2031-11-20',
    });
    expect(await saveEventAndNotify(d, d.event.version, after, NOW)).toBe('emailed');
    const saved = (await getAdminEvent(d.event.id))!.event as unknown as Record<string, unknown>;
    for (const [k, v] of Object.entries(after)) {
      const got = /_at$/.test(k) && saved[k] ? new Date(saved[k] as string).toISOString() : saved[k];
      expect([k, got]).toEqual([k, v]);
    }
  });

  it('send nothing when nothing changed', async () => {
    const d = await published();
    const same = record(d.event.title);
    expect(await saveEventAndNotify(d, d.event.version, same, NOW)).toBe('unchanged');
    expect(await mail(d.event.id)).toEqual(['event_approved']);
  });

  it('queue nothing and save nothing if someone else changed the event', async () => {
    const d = await published();
    await db.from('events').update({ summary: 'Changed meanwhile.' }).eq('id', d.event.id);
    await expect(
      saveEventAndNotify(d, d.event.version, record(d.event.title, { start_time: '19:00' }), NOW),
    ).rejects.toBeInstanceOf(VersionConflict);
    expect(await mail(d.event.id)).toEqual(['event_approved']);
  });

  it('roll the edit back if the email cannot be queued', async () => {
    const d = await published();
    const r = await db.rpc('update_event_with_notice', {
      p_id: d.event.id,
      p_version: d.event.version,
      p_record: record(d.event.title, { start_time: '19:00' }),
      p_emails: [
        {
          kind: 'event_updated',
          dedupe_key: `edit:${d.event.id}:x`,
          to_email: null,
          subject: 's',
          html: 'h',
          text_body: 't',
        },
      ],
    });
    expect(r.error).not.toBeNull();
    expect((await getAdminEvent(d.event.id))!.event.version).toBe(d.event.version);
  });
});
