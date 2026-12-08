/**
 * The admins' email about an import run: everything the source's imports
 * left for a person to review that no email has covered yet. Events carry
 * review_notice_due until one does (see upsert.ts), so a run that crashes or
 * fails leaves its notices for the next run to send.
 */
import { createHash } from 'node:crypto';
import { db } from '../db.ts';
import { queued, type QueuedEmail } from '../email/outbox.ts';
import { importSummaryForAdmins, type ImportReviewWork } from '../email/templates.ts';
import { unwrap } from '../result.ts';

const PAGE = 500;
const FIELDS =
  'id,title,slug,lang,all_day,starts_at,ends_at,local_start_date,local_end_date,timezone,status,flags,pending_changes';

type Row = ImportReviewWork['created'][number] & {
  status: 'pending' | 'approved' | 'rejected' | 'cancelled';
  flags: string[];
  pending_changes: Record<string, unknown> | null;
};

/** Outbox key for one admin's summary of one run. Hashed, so a long address still fits. */
export function importSummaryKey(runId: string, email: string): string {
  const hash = createHash('sha256').update(email.trim().toLowerCase()).digest('hex').slice(0, 16);
  return `import:${runId}:admin:${hash}`;
}

export interface ReviewNotices {
  emails: QueuedEmail[];
  /** Every event read, to clear: those emailed now, and those someone dealt with already. */
  notified: string[];
}

/** Sorts an event by what it needs now, or null if a person has already dealt with it. */
function kindOf(e: Row): keyof ImportReviewWork | null {
  const open = e.status === 'pending' || e.status === 'approved';
  if (open && e.flags.includes('cancel_requested')) return 'cancelled';
  if (e.status === 'pending') return 'created';
  // Cancelled events stay public, so changes to them are held for review too.
  const published = e.status === 'approved' || e.status === 'cancelled';
  if (published && e.pending_changes && Object.keys(e.pending_changes).length) return 'changed';
  return null;
}

export async function reviewNotices(
  source: { id: string; name: string },
  runId: string,
  admins: () => Promise<string[]>,
): Promise<ReviewNotices> {
  const work: ImportReviewWork = { created: [], changed: [], cancelled: [] };
  const notified: string[] = [];
  const resolved: string[] = [];
  let after: string | null = null;
  for (;;) {
    let q = db()
      .from('events')
      .select(FIELDS)
      .eq('source_id', source.id)
      .eq('review_notice_due', true)
      .order('id')
      .limit(PAGE);
    if (after) q = q.gt('id', after);
    const rows = unwrap(await q, 'supabase', 'reading events to tell admins about') as unknown as Row[];
    for (const e of rows) {
      notified.push(e.id);
      const kind = kindOf(e);
      if (kind) work[kind].push(e);
      else resolved.push(e.id);
    }
    if (rows.length < PAGE) break;
    after = rows[rows.length - 1]!.id;
  }
  const total = work.created.length + work.changed.length + work.cancelled.length;
  if (!total) return { emails: [], notified };
  // Read in id order (stable paging); listed soonest first.
  for (const list of [work.created, work.changed, work.cancelled])
    list.sort((a, b) => a.local_start_date.localeCompare(b.local_start_date) || a.title.localeCompare(b.title));
  const content = importSummaryForAdmins(source.name, work);
  const emails = (await admins()).map((to) => queued('admin_import_summary', importSummaryKey(runId, to), to, content));
  // With nobody to tell, keep the work marked for a later run; clear only what's dealt with.
  if (!emails.length) return { emails, notified: resolved };
  return { emails, notified };
}
