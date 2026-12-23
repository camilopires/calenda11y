/**
 * Which parts of the event form an admin's edit changed, named as the form
 * names them, for the email to the person who added the event.
 */
import { SECTIONS, sectionKeys } from '../forms/correction.ts';
import { recordToForm, validateEvent, type EventRecord } from '../forms/event.ts';

export type Changes = { kind: 'sections'; list: string[] } | { kind: 'unchanged' } | { kind: 'unknown' };

/** Compares two records made the same way (both through validateEvent). */
export function changedSections(before: EventRecord | null, after: EventRecord): Changes {
  if (!before) return { kind: 'unknown' };
  const list = sectionKeys
    .filter((s) => SECTIONS[s].record.some((k) => JSON.stringify(before[k]) !== JSON.stringify(after[k])))
    .map((s) => SECTIONS[s].label);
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
