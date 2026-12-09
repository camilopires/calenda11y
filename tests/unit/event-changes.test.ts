import { describe, expect, it } from 'vitest';
import { changedSections, previousRecord } from '../../src/lib/admin/changes.ts';
import { EMPTY_EVENT_FORM, validateEvent, type EventFormValues, type EventRecord } from '../../src/lib/forms/event.ts';

const NOW = new Date('2031-11-01T12:00:00Z');
const form = (o: Partial<EventFormValues> = {}): EventFormValues => ({
  ...EMPTY_EVENT_FORM,
  title: 'Lisbon meetup',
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
const record = (o: Partial<EventFormValues> = {}): EventRecord => {
  const r = validateEvent(form(o), { now: NOW, allowPast: true });
  if (!r.ok) throw new Error(JSON.stringify(r.errors));
  return r.record;
};

describe('changedSections', () => {
  it('names the parts of the form that changed, in form order', () => {
    const c = changedSections(record(), record({ start_time: '19:00', venue: 'Rua 1', access: ['captions'] }));
    expect(c).toEqual({ kind: 'sections', list: ['When', 'Where', 'Access'] });
  });

  it('says nothing changed when nothing did', () => {
    expect(changedSections(record(), record())).toEqual({ kind: 'unchanged' });
  });

  it("can't tell what changed without the old details", () => {
    expect(changedSections(null, record())).toEqual({ kind: 'unknown' });
  });
});

describe('previousRecord', () => {
  // The database gives times back as "2031-12-03T18:30:00+00:00", not as the form saved them.
  const stored = (r: EventRecord) => ({
    ...r,
    starts_at: r.starts_at && new Date(r.starts_at).toISOString().replace('.000Z', '+00:00'),
    ends_at: r.ends_at && new Date(r.ends_at).toISOString().replace('.000Z', '+00:00'),
  });

  it('rebuilds the saved details so an unchanged form compares equal', () => {
    const r = record();
    expect(changedSections(previousRecord(stored(r), NOW), r)).toEqual({ kind: 'unchanged' });
  });

  it('works for an event that has already happened', () => {
    const r = record({ start_date: '2020-01-01' });
    expect(changedSections(previousRecord(stored(r), NOW), r)).toEqual({ kind: 'unchanged' });
  });

  it('gives null for saved details the form would refuse', () => {
    expect(previousRecord({ ...stored(record()), title: '' }, NOW)).toBeNull();
  });
});
