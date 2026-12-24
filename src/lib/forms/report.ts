import { randomUUID } from 'node:crypto';
import { adminEmails } from '../admin/admins.ts';
import { db } from '../db.ts';
import { queued, sendNow } from '../email/outbox.ts';
import { reportForAdmins, reportReceived, reportResolved } from '../email/templates.ts';
import { ServiceError, unwrap } from '../result.ts';
import { LIMITS, allow } from '../security/ratelimit.ts';
import { isTrusted } from '../security/trusted.ts';
import { sectionLabels, type Correction } from './correction.ts';
import type { FieldErrors } from './errors.ts';
import { isEmail } from './event.ts';

export const REPORT_REASONS = {
  wrong_details: 'Some details are wrong, like the date, time or place',
  cancelled: 'The event has been cancelled or moved',
  access_problem: 'The access information is wrong',
  not_accessibility: "It isn't about accessibility",
  spam: "It's spam or not a real event",
  other: 'Something else',
} as const;
export type ReportReason = keyof typeof REPORT_REASONS;

/** For these, we show the event's details to correct, unless they'd rather describe the problem. */
export const canCorrect = (reason: string): boolean => reason === 'wrong_details' || reason === 'access_problem';

export interface ReportValues {
  reason: string;
  details: string;
  email: string;
}

export function validateReport(v: ReportValues): FieldErrors {
  const errors: FieldErrors = {};
  if (!(v.reason in REPORT_REASONS)) errors.reason = 'Choose what the problem is';
  if (v.reason === 'other' && !v.details) errors.details = 'Tell us what the problem is';
  if (v.details.length > 2000) errors.details = 'Your description must be 2,000 characters or fewer';
  if (v.email && !isEmail(v.email)) errors.email = 'Enter an email address in the right format, like name@example.com';
  return errors;
}

/** Someone chose to describe wrong details instead of correcting them, so the description is all we have. */
export function validateDescription(v: ReportValues): FieldErrors {
  const errors = validateReport(v);
  if (!v.details && !errors.details) errors.details = 'Tell us what is wrong';
  return errors;
}

export async function createReport(
  event: { id: string; title: string; slug: string; lang?: string | null },
  v: ReportValues,
  nonce: string,
  correction: Correction | null = null,
): Promise<'created' | 'already_submitted'> {
  const id = randomUUID();
  const reasonText = REPORT_REASONS[v.reason as ReportReason];
  const prefix = `report:${nonce}:`;
  // Shares the site-wide limit on admin notices with new submissions. Trusted addresses have no limits.
  const trusted = await isTrusted(v.email);
  const notifyOk = trusted || (await allow(LIMITS.adminNotifyGlobal, 'admin-notify'));
  if (!notifyOk) console.warn('[report] admin notice limit reached; the report is saved without an email');
  const emails = (notifyOk ? await adminEmails() : []).map((to) =>
    queued(
      'admin_report',
      `${prefix}${to}`,
      to,
      reportForAdmins(
        event,
        reasonText,
        v.details || null,
        correction && { id, sections: sectionLabels(correction.sections) },
      ),
    ),
  );
  // The address isn't verified, so its receipts are limited, unless admins trust it.
  const receipt =
    !!v.email && (trusted || (await allow(LIMITS.reportAckPerRecipient, `report:${v.email.toLowerCase()}`)));
  if (v.email && !receipt) console.warn('[report] receipt limit reached for this address; no receipt sent');
  if (receipt) emails.push(queued('report_received', `${prefix}reporter`, v.email, reportReceived(event)));
  const { error } = await db().rpc('create_report', {
    p_report: {
      id,
      event_id: event.id,
      reason: v.reason,
      details: v.details,
      reporter_email: v.email,
      receipt_sent: receipt,
      correction,
    },
    p_nonce: nonce,
    p_emails: emails,
  });
  if (error?.message === 'already_submitted') return 'already_submitted';
  if (error) throw new ServiceError('supabase', `creating report: ${error.message}`, error.code);
  try {
    await sendNow(prefix);
  } catch (err) {
    console.error('[report] sending emails now failed; they will be retried', err);
  }
  return 'created';
}

/**
 * Marks a report as dealt with, and tells the reporter if they were sent a
 * receipt (so the follow-ups to one address are limited like the receipts).
 * Returns false if it was already dealt with. Corrections need a decision
 * instead (see lib/admin/corrections.ts), and the database refuses them here.
 */
export async function resolveReport(id: string, adminId: string): Promise<boolean> {
  const row = unwrap(
    await db()
      .from('event_reports')
      .select('reporter_email, receipt_sent, event:events(title, slug, lang)')
      .eq('id', id)
      .maybeSingle(),
    'supabase',
    'reading report',
  ) as unknown as {
    reporter_email: string | null;
    receipt_sent: boolean;
    event: { title: string; slug: string; lang: string | null };
  } | null;
  if (!row) return false;
  const emails =
    row.reporter_email && row.receipt_sent
      ? [queued('report_resolved', `report:${id}:resolved`, row.reporter_email, reportResolved(row.event))]
      : [];
  const resolved = unwrap(
    await db().rpc('resolve_report', { p_id: id, p_admin: adminId, p_emails: emails }),
    'supabase',
    'resolving report',
  ) as boolean;
  if (resolved && emails.length) {
    try {
      await sendNow(`report:${id}:`);
    } catch (err) {
      console.error('[report] sending the email now failed; it will be retried', err);
    }
  }
  return resolved;
}

/** Opens a report again. False if it can't be: it's already open, or its correction has changed the event. */
export async function reopenReport(id: string): Promise<boolean> {
  return unwrap(await db().rpc('reopen_report', { p_id: id }), 'supabase', 'reopening report') as boolean;
}
