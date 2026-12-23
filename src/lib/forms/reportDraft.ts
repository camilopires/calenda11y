/** What someone has entered so far on the report form, carried between its steps in a signed field. */
import { makeCorrection, type Correction } from './correction.ts';
import type { EventFormValues, EventRecord } from './event.ts';
import { canCorrect, type ReportValues } from './report.ts';

export interface ReportDraft {
  values: ReportValues;
  /** The event as they were shown it, so an edit made meanwhile isn't taken for their correction. */
  saved?: EventRecord;
  /** The event form as they corrected it. */
  corrected?: EventFormValues;
  /** They chose to describe the problem instead of correcting it. */
  describe?: boolean | undefined;
}

/**
 * Signed forms never expire, so one opened before corrections existed can
 * still arrive. Its field holds just the answers, which are a description.
 */
export function readDraft(data: ReportDraft | ReportValues): ReportDraft {
  return 'values' in data ? data : { values: data, describe: true };
}

/** The correction in a draft, or null if they changed nothing or are describing the problem. */
export function draftCorrection({ values, saved, corrected, describe }: ReportDraft): Correction | null {
  return canCorrect(values.reason) && !describe && saved && corrected ? makeCorrection(saved, corrected) : null;
}
