/**
 * Suggested corrections to a published event: what someone changed on a
 * pre-filled event form, split into the sections an admin accepts or not.
 *
 * Values are kept as the form had them, to show and to check again when an
 * admin approves, along with the exact saved values, so any later edit to
 * the same section is noticed.
 */
import { formatLongDate, isIsoDate } from '../events/dates.ts';
import { ACCESS_LABELS, FORMAT_LABELS, PRICE_LABELS, TOPIC_LABELS, TYPE_LABELS, countryName } from '../events/model.ts';
import type { FieldErrors } from './errors.ts';
import { languageName, recordToForm, validateEvent, type EventFormValues, type EventRecord } from './event.ts';

interface Section {
  /** Named as the form names it. */
  label: string;
  form: ReadonlyArray<keyof EventFormValues>;
  record: ReadonlyArray<keyof EventRecord>;
}

/** Every part of the event form, in form order. Fields that depend on each other share a section. */
export const SECTIONS = {
  title: { label: 'Event name', form: ['title'], record: ['title'] },
  summary: { label: 'Summary', form: ['summary'], record: ['summary'] },
  types: { label: 'Kind of event', form: ['types'], record: ['types'] },
  topics: { label: 'Topics', form: ['topics'], record: ['topics'] },
  description: { label: 'More details', form: ['description'], record: ['description'] },
  lang: { label: 'Language', form: ['lang'], record: ['lang'] },
  organiser: { label: 'Who is running it', form: ['organiser'], record: ['organiser'] },
  url: { label: 'Event website', form: ['url'], record: ['url'] },
  when: {
    label: 'When',
    form: ['timing', 'start_date', 'start_time', 'end_date', 'end_time', 'timezone'],
    record: ['all_day', 'start_date', 'end_date', 'starts_at', 'ends_at', 'timezone'],
  },
  where: {
    label: 'Where',
    form: ['format', 'country', 'city', 'venue'],
    record: ['format', 'country_code', 'city', 'venue'],
  },
  price: { label: 'Price', form: ['price'], record: ['price'] },
  access: {
    label: 'Access',
    form: ['access', 'access_notes'],
    record: [
      'captions',
      'sign_language',
      'step_free',
      'quiet_room',
      'hearing_loop',
      'remote_attendance',
      'access_notes',
    ],
  },
  cfp: { label: 'Call for speakers', form: ['cfp_url', 'cfp_closes_on'], record: ['cfp_url', 'cfp_closes_on'] },
} as const satisfies Record<string, Section>;

export type SectionKey = keyof typeof SECTIONS;
export const sectionKeys = Object.keys(SECTIONS) as SectionKey[];

// A field added to the form or the saved event must be given a section.
type Missing =
  | Exclude<keyof EventFormValues, (typeof SECTIONS)[SectionKey]['form'][number]>
  | Exclude<keyof EventRecord, (typeof SECTIONS)[SectionKey]['record'][number]>;
true satisfies [Missing] extends [never] ? true : never;

export const isSectionKey = (k: unknown): k is SectionKey => typeof k === 'string' && Object.hasOwn(SECTIONS, k);
export const sectionLabels = (keys: readonly SectionKey[]): string[] => keys.map((k) => SECTIONS[k].label);

export interface Correction {
  /** The changed sections, in form order. Never empty. */
  sections: SectionKey[];
  /** Form values of those sections: as the person saw them, and as they corrected them. */
  before: Partial<EventFormValues>;
  after: Partial<EventFormValues>;
  /** Exactly what the database held for those sections when the person saw the form. */
  saved: Partial<EventRecord>;
  /** The language the event was in, before and after, for marking up its text. */
  lang: { before: string; after: string };
}

function pick<T extends object>(from: T, keys: Iterable<keyof T>): Partial<T> {
  const out: Partial<T> = {};
  for (const k of keys) out[k] = from[k];
  return out;
}
const formOf = (sections: readonly SectionKey[]): Array<keyof EventFormValues> =>
  sections.flatMap((s) => [...SECTIONS[s].form]);
const recordOf = (sections: readonly SectionKey[]): Array<keyof EventRecord> =>
  sections.flatMap((s) => [...SECTIONS[s].record]);

/** Just the event's details, from any row that includes them. An imported event can lack some the form requires. */
export const pickRecord = (row: { [K in keyof EventRecord]: EventRecord[K] | null }): EventRecord =>
  pick(row as EventRecord, recordOf(sectionKeys)) as EventRecord;

// ---------------------------------------------------------------------------
// Comparing
// ---------------------------------------------------------------------------

const tidy = (s: string) => s.replace(/\r\n?/g, '\n').trim();
const link = (s: string) => {
  try {
    return new URL(s).href;
  } catch {
    return s;
  }
};

/** A section's values in one standard form, so only real differences count. */
function comparable(section: SectionKey, v: EventFormValues): string {
  if (section === 'when') {
    const timed = v.timing === 'timed';
    return JSON.stringify([
      v.timing,
      v.start_date,
      v.end_date || v.start_date,
      timed && v.start_time,
      timed && v.end_time,
      v.timezone,
    ]);
  }
  if (section === 'where' && v.format === 'online') return 'online';
  return JSON.stringify(
    SECTIONS[section].form.map((k) => {
      const value = v[k];
      if (typeof value !== 'string') return [...value].sort();
      return k === 'url' || k === 'cfp_url' ? link(tidy(value)) : tidy(value);
    }),
  );
}

/** What someone changed, or null if nothing. `saved` is the event as they were shown it. */
export function makeCorrection(saved: EventRecord, after: EventFormValues): Correction | null {
  const before = recordToForm(saved);
  const sections = sectionKeys.filter((s) => comparable(s, before) !== comparable(s, after));
  if (!sections.length) return null;
  return {
    sections,
    before: pick(before, formOf(sections)),
    after: pick(after, formOf(sections)),
    saved: pick(saved, recordOf(sections)),
    lang: { before: before.lang, after: after.lang },
  };
}

/** Reads a stored correction. Null if it isn't one this code understands. */
export function parseCorrection(json: unknown): Correction | null {
  if (!json || typeof json !== 'object') return null;
  const c = json as Partial<Record<keyof Correction, unknown>>;
  if (!Array.isArray(c.sections) || !c.sections.length || !c.sections.every(isSectionKey)) return null;
  const sections = c.sections;
  const values = (v: unknown) =>
    !!v &&
    typeof v === 'object' &&
    formOf(sections).every((k) => {
      const value = (v as Record<string, unknown>)[k];
      return k === 'types' || k === 'topics' || k === 'access'
        ? Array.isArray(value) && value.every((x) => typeof x === 'string')
        : typeof value === 'string';
    });
  const { saved } = c;
  const lang = c.lang as Partial<Correction['lang']> | null | undefined;
  const ok =
    values(c.before) &&
    values(c.after) &&
    !!saved &&
    typeof saved === 'object' &&
    recordOf(sections).every((k) => k in saved) &&
    typeof lang?.before === 'string' &&
    typeof lang.after === 'string';
  return ok ? (json as Correction) : null;
}

/**
 * Where a suggested section stands against the event now:
 *  - already: the event says the same;
 *  - stale: someone edited that section after the person saw it;
 *  - open: still as the person saw it.
 */
export type SectionState = 'open' | 'stale' | 'already';

export function sectionState(c: Correction, now: EventRecord, section: SectionKey): SectionState {
  const suggested = { ...recordToForm(now), ...pick(c.after, SECTIONS[section].form) };
  if (comparable(section, recordToForm(now)) === comparable(section, suggested)) return 'already';
  const same = SECTIONS[section].record.every((k) => JSON.stringify(c.saved[k]) === JSON.stringify(now[k]));
  return same ? 'open' : 'stale';
}

// ---------------------------------------------------------------------------
// Checking and applying
// ---------------------------------------------------------------------------

/** Passes every check, to stand in for sections that aren't being checked. */
const VALID: EventFormValues = {
  title: 'x',
  summary: 'x',
  description: '',
  lang: 'en',
  organiser: 'x',
  url: 'https://example.org/',
  timing: 'all_day',
  start_date: '2200-12-31',
  start_time: '',
  end_date: '',
  end_time: '',
  timezone: 'UTC',
  format: 'online',
  types: ['other'],
  topics: [],
  country: '',
  city: '',
  venue: '',
  price: 'free',
  access: [],
  access_notes: '',
  cfp_url: '',
  cfp_closes_on: '',
};

export type SectionsValidation = { ok: true; fields: Partial<EventRecord> } | { ok: false; errors: FieldErrors };

/**
 * Checks some sections of an event, and gives their fields ready to save.
 * The rest aren't checked: an imported event can lack an organiser or a
 * type, and that mustn't stop someone correcting its date. `saved` is the
 * event being corrected, for what they left alone inside these sections.
 */
export function validateSections(
  values: EventFormValues,
  sections: readonly SectionKey[],
  saved: EventRecord,
): SectionsValidation {
  const checking = { ...VALID, ...pick(values, formOf(sections)) };
  // The town can be missing too, so correcting just the venue mustn't need one.
  const noTown = sections.includes('where') && saved.format !== 'online' && !saved.city && !tidy(values.city);
  if (noTown) checking.city = VALID.title;
  const r = validateEvent(checking, { now: new Date(), allowPast: true });
  const errors: FieldErrors = r.ok ? {} : { ...r.errors };
  // The one rule between sections: it's broken by changing either of them.
  if (
    (sections.includes('when') || sections.includes('cfp')) &&
    !errors.cfp_closes_on &&
    isIsoDate(values.start_date) &&
    isIsoDate(values.cfp_closes_on) &&
    values.cfp_closes_on > values.start_date
  )
    errors.cfp_closes_on = 'The last day to apply must be on or before the day the event starts';
  if (!r.ok || Object.keys(errors).length) return { ok: false, errors };
  const fields = pick(r.record, recordOf(sections));
  if (noTown) fields.city = null;
  return {
    ok: true,
    fields: sections.includes('when') ? { ...fields, ...keptTimes(values, r.record, saved) } : fields,
  };
}

/**
 * The form shows times to the minute, and can't say which 01:30 is meant on
 * the night the clocks go back. So a start or end left alone keeps its exact
 * saved time, rather than one worked out again from the form.
 */
function keptTimes(values: EventFormValues, checked: EventRecord, saved: EventRecord): Partial<EventRecord> {
  if (checked.all_day || saved.all_day || values.timezone !== saved.timezone) return {};
  const was = recordToForm(saved);
  const sameStart = values.start_date === was.start_date && values.start_time === was.start_time;
  const sameEnd = (values.end_date || values.start_date) === was.end_date && values.end_time === was.end_time;
  const times = {
    starts_at: sameStart ? saved.starts_at : checked.starts_at,
    ends_at: sameEnd ? saved.ends_at : checked.ends_at,
  };
  // Both within the repeated hour: only the worked-out pair is sure to be in order.
  return Date.parse(times.ends_at!) > Date.parse(times.starts_at!) ? times : {};
}

/** The event's form values now, with the suggested ones for the chosen sections. */
export const withSections = (now: EventRecord, c: Correction, sections: readonly SectionKey[]): EventFormValues => ({
  ...recordToForm(now),
  ...pick(c.after, formOf(sections)),
});

/** The event's details with some fields replaced. Every other value stays exactly as saved. */
export const applyFields = (now: EventRecord, fields: Partial<EventRecord>): EventRecord => ({
  ...pickRecord(now),
  ...fields,
});

// ---------------------------------------------------------------------------
// Showing
// ---------------------------------------------------------------------------

export interface Line {
  text: string;
  /** The event's own words, so in the event's language. */
  own?: true;
}

const day = (d: string) => (isIsoDate(d) ? formatLongDate(d) : d);
const label = (labels: Record<string, string>, key: string) => labels[key] ?? key;

function whenText(v: EventFormValues): string {
  const end = v.end_date && v.end_date !== v.start_date ? v.end_date : null;
  if (v.timing === 'all_day') return `${day(v.start_date)}${end ? ` to ${day(end)}` : ''}, all day`;
  return `${day(v.start_date)}, ${v.start_time} to ${end ? `${day(end)}, ` : ''}${v.end_time}`;
}

/** A section's values in words, one line each. Needs that section's fields only. */
export function describeSection(section: SectionKey, values: Partial<EventFormValues>): Line[] {
  const v = values as EventFormValues;
  const lines = ((): Line[] => {
    switch (section) {
      case 'title':
      case 'summary':
      case 'description':
      case 'organiser':
        return [{ text: v[section], own: true }];
      case 'url':
        return [{ text: v.url }];
      case 'types':
        return v.types.map((t) => ({ text: label(TYPE_LABELS, t) }));
      case 'topics':
        return v.topics.map((t) => ({ text: label(TOPIC_LABELS, t) }));
      case 'lang':
        return [{ text: languageName(v.lang) }];
      case 'when':
        return [{ text: whenText(v) }, { text: `Time zone: ${v.timezone.replace(/_/g, ' ')}` }];
      case 'where':
        return [
          { text: label(FORMAT_LABELS, v.format) },
          ...(v.format === 'online'
            ? []
            : [
                { text: v.venue, own: true as const },
                { text: v.city, own: true as const },
                { text: v.country && countryName(v.country) },
              ]),
        ];
      case 'price':
        return [{ text: label(PRICE_LABELS, v.price) }];
      case 'access':
        return [...v.access.map((a) => ({ text: label(ACCESS_LABELS, a) })), { text: v.access_notes, own: true }];
      case 'cfp':
        return [{ text: v.cfp_url }, { text: v.cfp_closes_on && `Last day to apply: ${day(v.cfp_closes_on)}` }];
    }
  })().filter((l) => l.text);
  if (lines.length) return lines;
  return [{ text: ['types', 'topics', 'access', 'cfp'].includes(section) ? 'None' : 'Not given' }];
}
