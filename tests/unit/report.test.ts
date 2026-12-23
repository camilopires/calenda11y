import { describe, expect, it } from 'vitest';
import { draftCorrection, readDraft } from '../../src/lib/forms/reportDraft.ts';
import { EMPTY_EVENT_FORM, recordToForm, validateEvent } from '../../src/lib/forms/event.ts';
import { validateDescription, validateReport } from '../../src/lib/forms/report.ts';

describe('validateReport', () => {
  it('needs a reason, and details for "something else"', () => {
    expect(validateReport({ reason: '', details: '', email: '' })).toEqual({ reason: 'Choose what the problem is' });
    expect(validateReport({ reason: 'other', details: '', email: '' })).toEqual({
      details: 'Tell us what the problem is',
    });
    expect(validateReport({ reason: 'cancelled', details: '', email: '' })).toEqual({});
  });
  it('checks the optional email', () => {
    expect(validateReport({ reason: 'spam', details: '', email: 'x' }).email).toMatch(/right format/);
  });
});

describe('validateDescription', () => {
  it('needs details when they are all we have', () => {
    const v = { reason: 'wrong_details', details: '', email: '' };
    expect(validateReport(v)).toEqual({});
    expect(validateDescription(v)).toEqual({ details: 'Tell us what is wrong' });
    expect(validateDescription({ ...v, details: 'The date' })).toEqual({});
  });
});

describe('the draft carried between steps', () => {
  const r = validateEvent(
    {
      ...EMPTY_EVENT_FORM,
      title: 'Meetup',
      summary: 'Talks.',
      organiser: 'Org',
      url: 'https://example.org/',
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
  const saved = r.record;
  const values = { reason: 'wrong_details', details: 'x', email: '' };
  const corrected = { ...recordToForm(saved), title: 'New' };

  it('reads one from a page opened before corrections existed', () => {
    expect(readDraft(values)).toEqual({ values, describe: true });
    expect(readDraft({ values, saved })).toEqual({ values, saved });
  });
  it('has a correction only if they made one and still want to', () => {
    expect(draftCorrection({ values, saved, corrected })?.sections).toEqual(['title']);
    expect(draftCorrection({ values, saved, corrected, describe: true })).toBeNull();
    expect(draftCorrection({ values: { ...values, reason: 'spam' }, saved, corrected })).toBeNull();
    expect(draftCorrection({ values, saved, corrected: recordToForm(saved) })).toBeNull();
    expect(draftCorrection({ values })).toBeNull();
  });
});
