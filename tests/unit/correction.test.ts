import { describe, expect, it } from 'vitest';
import {
  SECTIONS,
  applyFields,
  describeSection,
  makeCorrection,
  parseCorrection,
  pickRecord,
  sectionKeys,
  sectionState,
  validateSections,
  withSections,
  type SectionKey,
} from '../../src/lib/forms/correction.ts';
import {
  EMPTY_EVENT_FORM,
  recordToForm,
  validateEvent,
  type EventFormValues,
  type EventRecord,
} from '../../src/lib/forms/event.ts';

const NOW = new Date('2031-11-01T12:00:00Z');
const full: EventFormValues = {
  title: 'Lisbon meetup',
  summary: 'Short talks.',
  description: 'First line.\n\nSecond line.',
  lang: 'en',
  organiser: 'A11y Lisboa',
  url: 'https://example.org/lisbon',
  timing: 'timed',
  start_date: '2031-12-03',
  start_time: '18:30',
  end_date: '',
  end_time: '20:30',
  timezone: 'Europe/Lisbon',
  format: 'in_person',
  types: ['meetup'],
  topics: ['testing'],
  country: 'PT',
  city: 'Lisbon',
  venue: 'Rua 1',
  price: 'free',
  access: ['captions'],
  access_notes: 'Lift.',
  cfp_url: 'https://example.org/cfp',
  cfp_closes_on: '2031-11-20',
};
const record = (o: Partial<EventFormValues> = {}): EventRecord => {
  const r = validateEvent({ ...full, ...o }, { now: NOW, allowPast: true });
  if (!r.ok) throw new Error(JSON.stringify(r.errors));
  return r.record;
};
/** As a scraped import can be: no organiser, website, type or city, and a language the form doesn't offer. */
const incomplete = (): EventRecord =>
  ({
    ...record({ cfp_url: '', cfp_closes_on: '' }),
    organiser: null,
    url: null,
    types: [],
    city: null,
    lang: 'cy',
    starts_at: '2031-12-03T18:30:45.123+00:00',
    ends_at: '2031-12-03T20:30:59+00:00',
  }) as unknown as EventRecord;

const edit = (saved: EventRecord, o: Partial<EventFormValues>) => ({ ...recordToForm(saved), ...o });

describe('the sections', () => {
  it('cover every field of the form and of the saved event exactly once', () => {
    const all = sectionKeys.map((k) => SECTIONS[k]);
    expect(all.flatMap((s) => [...s.form]).sort()).toEqual(Object.keys(EMPTY_EVENT_FORM).sort());
    expect(all.flatMap((s) => [...s.record]).sort()).toEqual(Object.keys(record()).sort());
  });
});

describe('makeCorrection', () => {
  it('is null when nothing changed, however the form sent it back', () => {
    const saved = { ...record(), description: ' First line.\r\n\r\nSecond line.\n', topics: ['testing', 'law'] };
    const same = edit(saved as EventRecord, {
      description: 'First line.\n\nSecond line.',
      topics: ['law', 'testing'],
      end_date: '2031-12-03',
      url: 'https://EXAMPLE.org/lisbon',
    });
    expect(makeCorrection(saved as EventRecord, same)).toBeNull();
    expect(makeCorrection(record(), edit(record(), { end_date: '' }))).toBeNull();
    expect(makeCorrection(incomplete(), recordToForm(incomplete()))).toBeNull();
  });

  it('ignores fields that do not apply: a place online, times all day', () => {
    const online = record({ format: 'online' });
    expect(makeCorrection(online, edit(online, { country: 'PT', city: 'Porto', venue: 'x' }))).toBeNull();
    const allDay = record({ timing: 'all_day' });
    expect(makeCorrection(allDay, edit(allDay, { start_time: '09:00', end_time: '10:00' }))).toBeNull();
  });

  it('keeps only the changed sections, with the exact saved values and both languages', () => {
    const saved = incomplete();
    const c = makeCorrection(saved, edit(saved, { start_time: '19:00', lang: 'pt' }))!;
    expect(c.sections).toEqual(['lang', 'when']);
    expect(c.before.start_time).toBe('18:30');
    expect(c.after.start_time).toBe('19:00');
    expect(c.saved.starts_at).toBe('2031-12-03T18:30:45.123+00:00');
    expect(c.lang).toEqual({ before: 'cy', after: 'pt' });
    expect(c.after).not.toHaveProperty('title');
    expect(c.saved).not.toHaveProperty('title');
  });

  it('notices each section', () => {
    const changes: Record<SectionKey, Partial<EventFormValues>> = {
      title: { title: 'x' },
      summary: { summary: 'x' },
      types: { types: ['talk'] },
      topics: { topics: [] },
      description: { description: '' },
      lang: { lang: 'pt' },
      organiser: { organiser: 'x' },
      url: { url: 'https://example.org/x' },
      when: { timezone: 'Europe/London' },
      where: { venue: '' },
      price: { price: 'paid' },
      access: { access_notes: 'x' },
      cfp: { cfp_closes_on: '' },
    };
    for (const k of sectionKeys) expect(makeCorrection(record(), edit(record(), changes[k]))?.sections).toEqual([k]);
  });
});

describe('parseCorrection', () => {
  const good = makeCorrection(record(), edit(record(), { title: 'New', types: ['talk'] }))!;
  it('reads back what was saved', () => {
    expect(parseCorrection(JSON.parse(JSON.stringify(good)))).toEqual(good);
  });
  it('gives null for anything else', () => {
    for (const bad of [
      null,
      'x',
      [],
      {},
      { ...good, sections: [] },
      { ...good, sections: ['nope'] },
      { ...good, sections: ['toString'] },
      { ...good, sections: ['title', 'when', 'types'] },
      { ...good, after: { ...good.after, title: 3 } },
      { ...good, after: { ...good.after, types: 'talk' } },
      { ...good, before: undefined },
      { ...good, saved: {} },
      { ...good, lang: { before: 'en' } },
    ])
      expect(parseCorrection(bad), JSON.stringify(bad)).toBeNull();
  });
});

describe('validateSections', () => {
  it('checks only the given sections, so an incomplete event can still be corrected', () => {
    const saved = incomplete();
    const v = edit(saved, { title: 'Better name' });
    expect(validateSections(v, ['title'], saved)).toEqual({ ok: true, fields: { title: 'Better name' } });
    expect(validateSections(v, ['organiser'], saved)).toMatchObject({ ok: false });
  });

  it('gives errors under the names the form uses', () => {
    const bad = { ...full, title: '', types: [], topics: ['nope'], city: '', price: '', end_time: '10:00' };
    const r = validateSections(bad, ['title', 'types', 'topics', 'where', 'price', 'when'], record());
    expect(r.ok).toBe(false);
    if (!r.ok) expect(Object.keys(r.errors).sort()).toEqual(['city', 'end_time', 'price', 'title', 'topic', 'type']);
  });

  it('accepts dates in the past, to correct events that have ended', () => {
    expect(validateSections({ ...full, start_date: '2020-01-01' }, ['when'], record()).ok).toBe(false); // the call closes after it
    expect(validateSections({ ...full, start_date: '2020-01-01', cfp_closes_on: '' }, ['when'], record()).ok).toBe(
      true,
    );
  });

  it('notices a call for speakers that would close after the start, whichever of the two changed', () => {
    const v = { ...full, start_date: '2031-11-10' };
    for (const s of [['when'], ['cfp'], ['when', 'cfp']] as SectionKey[][]) {
      const r = validateSections(v, s, record());
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.errors).toEqual({ cfp_closes_on: expect.stringMatching(/on or before the day/) });
    }
    expect(validateSections(v, ['title'], record()).ok).toBe(true);
  });

  it('gives the saved form of every section', () => {
    const other = record({ start_time: '09:00', end_time: '10:00' });
    const r = validateSections(full, [...sectionKeys], other);
    expect(r).toEqual({ ok: true, fields: record() });
  });
});

describe('details the person left alone inside a corrected section', () => {
  it('keeps the exact start when only the end changes, odd seconds and repeated hours included', () => {
    const saved = {
      ...record({ timezone: 'Europe/London', cfp_url: '', cfp_closes_on: '' }),
      // 01:30 for the second time that night, as the clocks go back.
      starts_at: '2031-10-26T01:30:12.345+00:00',
      ends_at: '2031-10-26T05:00:00+00:00',
    };
    const r = validateSections(edit(saved, { end_time: '06:00' }), ['when'], saved);
    expect(r).toMatchObject({
      ok: true,
      fields: { starts_at: '2031-10-26T01:30:12.345+00:00', ends_at: '2031-10-26T06:00:00.000Z' },
    });
  });

  it('keeps the exact end when only the start changes, but not once the time zone does', () => {
    const saved = incomplete();
    expect(validateSections(edit(saved, { start_time: '18:00' }), ['when'], saved)).toMatchObject({
      fields: { starts_at: '2031-12-03T18:00:00.000Z', ends_at: '2031-12-03T20:30:59+00:00' },
    });
    expect(validateSections(edit(saved, { timezone: 'Europe/Paris' }), ['when'], saved)).toMatchObject({
      fields: { starts_at: '2031-12-03T17:30:00.000Z', ends_at: '2031-12-03T19:30:00.000Z' },
    });
  });

  it("doesn't ask for a town the event never had, unless it was online", () => {
    const saved = incomplete();
    const r = validateSections(edit(saved, { venue: 'Hall' }), ['where'], saved);
    expect(r).toEqual({ ok: true, fields: { format: 'in_person', country_code: 'PT', city: null, venue: 'Hall' } });
    const online = record({ format: 'online' });
    const moved = edit(online, { format: 'in_person', country: 'PT' });
    expect(validateSections(moved, ['where'], online)).toEqual({ ok: false, errors: { city: expect.any(String) } });
    // Taking away a town it had is still a mistake.
    expect(validateSections(edit(record(), { city: '' }), ['where'], record()).ok).toBe(false);
  });
});

describe('applying a correction', () => {
  it('changes the chosen sections and leaves every other value exactly as it was', () => {
    const saved = incomplete();
    const c = makeCorrection(saved, edit(saved, { title: 'Better name', venue: 'Hall', city: 'Porto' }))!;
    const values = withSections(saved, c, ['title']);
    const r = validateSections(values, ['title'], saved);
    if (!r.ok) throw new Error(JSON.stringify(r.errors));
    expect(applyFields(saved, r.fields)).toEqual({ ...saved, title: 'Better name' });
  });

  it('sends only event details, not the rest of the row', () => {
    const row = { ...record(), id: 'x', status: 'approved', version: 3 };
    expect(Object.keys(pickRecord(row)).sort()).toEqual(Object.keys(record()).sort());
    expect(Object.keys(applyFields(row, {})).sort()).toEqual(Object.keys(record()).sort());
  });
});

describe('sectionState', () => {
  const saved = record();
  const c = makeCorrection(saved, edit(saved, { start_time: '19:00', title: 'New' }))!;
  it('is open while the event is as the person saw it', () => {
    expect(sectionState(c, saved, 'when')).toBe('open');
    expect(sectionState(c, { ...saved, venue: 'Other' }, 'when')).toBe('open');
  });
  it('is stale after any edit, even of seconds', () => {
    expect(sectionState(c, { ...saved, title: 'Other' }, 'title')).toBe('stale');
    expect(sectionState(c, { ...saved, starts_at: '2031-12-03T18:30:01.000Z' }, 'when')).toBe('stale');
  });
  it('is stale when a repeated clock-change hour moved to its other occurrence', () => {
    // 01:30 happens twice in London on 26 October 2031.
    const first = { ...record({ timezone: 'Europe/London', cfp_url: '', cfp_closes_on: '' }) };
    const at = (s: string) => ({ ...first, starts_at: s, ends_at: '2031-10-26T05:00:00.000Z' });
    const a = at('2031-10-26T00:30:00.000Z');
    const k = makeCorrection(a, edit(a, { end_time: '06:00' }))!;
    expect(sectionState(k, at('2031-10-26T01:30:00.000Z'), 'when')).toBe('stale');
  });
  it('is already done when the event says what was suggested', () => {
    expect(sectionState(c, record({ start_time: '19:00' }), 'when')).toBe('already');
  });
});

describe('describeSection', () => {
  const text = (k: SectionKey, v: Partial<EventFormValues> = {}) =>
    describeSection(k, { ...full, ...v }).map((l) => l.text);
  it('puts each section in words', () => {
    expect(text('when')).toEqual(['Wednesday 3 December 2031, 18:30 to 20:30', 'Time zone: Europe/Lisbon']);
    expect(text('when', { end_date: '2031-12-04' })[0]).toBe(
      'Wednesday 3 December 2031, 18:30 to Thursday 4 December 2031, 20:30',
    );
    expect(text('when', { timing: 'all_day' })[0]).toBe('Wednesday 3 December 2031, all day');
    expect(text('when', { timing: 'all_day', end_date: '2031-12-04' })[0]).toBe(
      'Wednesday 3 December 2031 to Thursday 4 December 2031, all day',
    );
    expect(text('where')).toEqual(['In person', 'Rua 1', 'Lisbon', 'Portugal']);
    expect(text('where', { format: 'online' })).toEqual(['Online']);
    expect(text('access')).toEqual(['Live captions', 'Lift.']);
    expect(text('access', { access: [], access_notes: '' })).toEqual(['None']);
    expect(text('types')).toEqual(['Meetup']);
    expect(text('price')).toEqual(['Free']);
    expect(text('lang')).toEqual(['English']);
    expect(text('cfp')).toEqual(['https://example.org/cfp', 'Last day to apply: Thursday 20 November 2031']);
    expect(text('cfp', { cfp_url: '', cfp_closes_on: '' })).toEqual(['None']);
    expect(text('organiser', { organiser: '' })).toEqual(['Not given']);
  });
  it("marks the event's own words, not ours, as in its language", () => {
    expect(describeSection('title', full)).toEqual([{ text: 'Lisbon meetup', own: true }]);
    expect(describeSection('access', full)).toEqual([{ text: 'Live captions' }, { text: 'Lift.', own: true }]);
  });
});
