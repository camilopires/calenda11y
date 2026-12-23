/** Deciding on suggested corrections. Callers must have passed requireAdmin(). */
import { db } from '../db.ts';
import { queued, sendNow } from '../email/outbox.ts';
import {
  correctionApproved,
  correctionDeclined,
  correctionPartlyApproved,
  eventUpdated,
  reportResolved,
} from '../email/templates.ts';
import {
  applyFields,
  parseCorrection,
  sectionLabels,
  sectionState,
  validateSections,
  withSections,
  type Correction,
  type SectionKey,
  type SectionState,
} from '../forms/correction.ts';
import type { FieldErrors } from '../forms/errors.ts';
import type { ReportReason } from '../forms/report.ts';
import { ServiceError, unwrapMaybe } from '../result.ts';
import { canNotifyEdit, getAdminEvent, type EventDetail } from './events.ts';

export type Outcome = 'approved' | 'partly_approved' | 'declined' | 'already_correct';

export const OUTCOMES: Record<Outcome, string> = {
  approved: 'Approved',
  partly_approved: 'Partly approved',
  declined: 'Declined',
  already_correct: 'Closed: the event was already correct',
};

interface ReportRow {
  id: string;
  event_id: string;
  reason: ReportReason;
  details: string | null;
  reporter_email: string | null;
  receipt_sent: boolean;
  resolution_emailed_at: string | null;
  created_at: string;
  resolved_at: string | null;
  outcome: Outcome | null;
  decline_reason: string | null;
}

export interface CorrectionReport {
  report: ReportRow;
  /** Null if the stored correction can't be read. It can still be declined. */
  correction: Correction | null;
  detail: EventDetail;
}

/** A report that suggests corrections, with the event as it is now. Null if there's no such report. */
export async function getCorrection(id: string): Promise<CorrectionReport | null> {
  if (!/^[0-9a-f-]{36}$/.test(id)) return null;
  const row = unwrapMaybe(
    await db()
      .from('event_reports')
      .select(
        'id, event_id, reason, details, reporter_email, receipt_sent, resolution_emailed_at, created_at, resolved_at, outcome, decline_reason, correction',
      )
      .eq('id', id)
      .not('correction', 'is', null)
      .maybeSingle(),
    'supabase',
    'reading correction',
  ) as (ReportRow & { correction: unknown }) | null;
  if (!row) return null;
  const detail = await getAdminEvent(row.event_id);
  if (!detail) return null;
  const { correction, ...report } = row;
  const parsed = parseCorrection(correction);
  if (!parsed) console.error(`[corrections] the correction on report ${id} can't be read`);
  return { report, correction: parsed, detail };
}

export function correctionStates(c: Correction, detail: EventDetail): Map<SectionKey, SectionState> {
  return new Map(c.sections.map((s) => [s, sectionState(c, detail.event, s)]));
}

/** Whether the person who sent it will be emailed the decision: they had a receipt, and no decision before. */
export const willEmailReporter = ({ report }: CorrectionReport): boolean =>
  !!report.reporter_email && report.receipt_sent && !report.resolution_emailed_at;

export type Decision = 'done' | 'already_resolved' | 'version_conflict';

async function decide(
  r: CorrectionReport,
  adminId: string,
  outcome: Outcome,
  args: { p_version?: number; p_record?: unknown; p_reason?: string },
  reporterEmail: ReturnType<typeof correctionApproved>,
  submitterEmails: ReturnType<typeof queued>[] = [],
): Promise<Decision> {
  const key = `report:${r.report.id}:resolved`;
  const reporterEmails = willEmailReporter(r)
    ? [queued('correction_decided', key, r.report.reporter_email!, reporterEmail)]
    : [];
  const { data, error } = await db().rpc('decide_correction', {
    p_id: r.report.id,
    p_admin: adminId,
    p_outcome: outcome,
    p_reporter_emails: reporterEmails,
    p_submitter_emails: submitterEmails,
    ...args,
  });
  if (error) throw new ServiceError('supabase', `deciding on correction: ${error.message}`, error.code);
  if (data === 'done') {
    try {
      if (reporterEmails.length) await sendNow(key);
      for (const e of submitterEmails) await sendNow(e.dedupe_key);
    } catch (err) {
      console.error('[corrections] sending emails now failed; they will be retried', err);
    }
  }
  return data as Decision;
}

/**
 * Saves the chosen sections of a correction to the event, and closes the
 * report. Sections that already match are left out. `version` is the event's
 * version the admin was looking at.
 */
export async function approveCorrection(
  r: CorrectionReport & { correction: Correction },
  adminId: string,
  chosen: readonly SectionKey[],
  version: number,
  notifySubmitter: boolean,
): Promise<
  | { status: 'done'; outcome: Outcome }
  | { status: Exclude<Decision, 'done'> }
  | { status: 'none_chosen' }
  | { status: 'invalid'; errors: FieldErrors }
> {
  const { correction, detail } = r;
  const e = detail.event;
  // The choices were made looking at other details, so they need another look.
  if (version !== e.version) return { status: 'version_conflict' };
  const states = correctionStates(correction, detail);
  const usable = correction.sections.filter((s) => states.get(s) !== 'already');
  const sections = usable.filter((s) => chosen.includes(s));
  if (!sections.length) return { status: 'none_chosen' };
  const checked = validateSections(withSections(e, correction, sections), sections, e);
  if (!checked.ok) return { status: 'invalid', errors: checked.errors };

  const record = applyFields(e, checked.fields);
  const labels = sectionLabels(sections);
  const outcome = sections.length === usable.length ? 'approved' : 'partly_approved';
  const named = { title: record.title, slug: e.slug, lang: record.lang };
  const isPublic = e.status === 'approved' || e.status === 'cancelled';
  const template = outcome === 'approved' ? correctionApproved : correctionPartlyApproved;
  const to = detail.submitter?.email;
  const status = await decide(
    r,
    adminId,
    outcome,
    { p_version: version, p_record: record },
    // An event that's off the site isn't "live", so it gets the plain email.
    isPublic ? template(named, labels) : reportResolved(named),
    notifySubmitter && to && canNotifyEdit(detail)
      ? [queued('event_updated', `edit:${e.id}:${version + 1}`, to, eventUpdated(named, labels))]
      : [],
  );
  return status === 'done' ? { status, outcome } : { status };
}

export function declineCorrection(r: CorrectionReport, adminId: string, reason: string): Promise<Decision> {
  return decide(r, adminId, 'declined', { p_reason: reason }, correctionDeclined(r.detail.event, reason || null));
}

/** Closes a correction the event already matches, without touching the event. A conflict if it doesn't match (any more). */
export async function closeAsAlreadyCorrect(r: CorrectionReport, adminId: string, version: number): Promise<Decision> {
  const matches = r.correction && [...correctionStates(r.correction, r.detail).values()].every((s) => s === 'already');
  if (!matches) return 'version_conflict';
  return decide(r, adminId, 'already_correct', { p_version: version }, reportResolved(r.detail.event));
}
