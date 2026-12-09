/**
 * Which parts of the event form an admin's edit changed, named as the form
 * names them, for the email to the person who added the event.
 */
import { recordToForm, validateEvent, type EventRecord } from '../forms/event.ts';

/** Each field's part of the form, in form order. Typed so a new field must be given one. */
const SECTION: Record<keyof EventRecord, string> = {
  title: 'Event name',
  summary: 'Summary',
  types: 'Kind of event',
  topics: 'Topics',
  description: 'More details',
  lang: 'Language',
  organiser: 'Who is running it',
  url: 'Event website',
  all_day: 'When',
  start_date: 'When',
  end_date: 'When',
  starts_at: 'When',
  ends_at: 'When',
  timezone: 'When',
  format: 'Where',
  country_code: 'Where',
  city: 'Where',
  venue: 'Where',
  price: 'Price',
  captions: 'Access',
  sign_language: 'Access',
  step_free: 'Access',
  quiet_room: 'Access',
  hearing_loop: 'Access',
  remote_attendance: 'Access',
  access_notes: 'Access',
  cfp_url: 'Call for speakers',
  cfp_closes_on: 'Call for speakers',
};

export type Changes = { kind: 'sections'; list: string[] } | { kind: 'unchanged' } | { kind: 'unknown' };

/** Compares two records made the same way (both through validateEvent). */
export function changedSections(before: EventRecord | null, after: EventRecord): Changes {
  if (!before) return { kind: 'unknown' };
  const list: string[] = [];
  for (const [field, section] of Object.entries(SECTION) as Array<[keyof EventRecord, string]>) {
    if (JSON.stringify(before[field]) !== JSON.stringify(after[field]) && !list.includes(section)) list.push(section);
  }
  return list.length ? { kind: 'sections', list } : { kind: 'unchanged' };
}

/**
 * The saved event as the form would save it, so it compares like for like
 * with an edit (the database writes times differently). Null if the form
 * would refuse the saved details, for example from an old import.
 */
export function previousRecord(saved: EventRecord, now: Date): EventRecord | null {
  const r = validateEvent(recordToForm(saved), { now, allowPast: true });
  return r.ok ? r.record : null;
}
