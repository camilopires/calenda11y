/**
 * The admins' email about an import run: everything the source's imports
 * left for a person to review that no email has covered yet. Events carry
 * review_notice_due (set by upsert.ts) or missing_notice_due (set when the
 * source stops listing them) until one does, so a run that crashes or fails
 * leaves its notices for the next run to send.
 */
import { db } from '../db.ts';
import { addressHash, queued, type QueuedEmail } from '../email/outbox.ts';
import { importSummaryForAdmins, type ImportReviewWork } from '../email/templates.ts';
import { unwrap } from '../result.ts';

const PAGE = 500;
const FIELDS =
  'id,title,slug,lang,all_day,starts_at,ends_at,local_start_date,local_end_date,timezone,status,flags,pending_changes,' +
  'source_uid,review_notice_due,missing_notice_due';

type Row = ImportReviewWork['created'][number] & {
  status: 'pending' | 'approved' | 'rejected' | 'cancelled';
  flags: string[];
  pending_changes: Record<string, unknown> | null;
  source_uid: string;
  review_notice_due: boolean;
  missing_notice_due: boolean;
};

/** Outbox key for one admin's summary of one run. Hashed, so a long address still fits. */
export function importSummaryKey(runId: string, email: string): string {
  return `import:${runId}:admin:${addressHash(email)}`;
}

export interface ReviewNotices {
  emails: QueuedEmail[];
  /** Events whose review notice to clear: those emailed now, and those someone dealt with already. */
  notified: string[];
  /** The same for missing-from-source notices. */
  missingNotified: string[];
}

/** Sorts an event by what it needs now, or null if a person has already dealt with it. */
function kindOf(e: Row): Exclude<keyof ImportReviewWork, 'missing'> | null {
  const open = e.status === 'pending' || e.status === 'approved';
  if (open && e.flags.includes('cancel_requested')) return 'cancelled';
  if (e.status === 'pending') return 'created';
  // Cancelled events stay public, so changes to them are held for review too.
  const published = e.status === 'approved' || e.status === 'cancelled';
  if (published && e.pending_changes && Object.keys(e.pending_changes).length) return 'changed';
  return null;
}

/** Source ids among `uids` that this run read, so a missing event that came back isn't listed. */
async function readThisRun(runId: string, uids: string[]): Promise<Set<string>> {
  const seen = new Set<string>();
  for (let i = 0; i < uids.length; i += PAGE) {
    const rows = unwrap(
      await db()
        .from('import_items')
        .select('source_uid')
        .eq('run_id', runId)
        .in('source_uid', uids.slice(i, i + PAGE)),
      'supabase',
      "reading this run's items",
    ) as Array<{ source_uid: string }>;
    for (const r of rows) seen.add(r.source_uid);
  }
  return seen;
}

export async function reviewNotices(
  source: { id: string; name: string },
  runId: string,
  admins: () => Promise<string[]>,
): Promise<ReviewNotices> {
  const work: ImportReviewWork = { created: [], changed: [], cancelled: [], missing: [] };
  const notified: string[] = [];
  const missingNotified: string[] = [];
  const resolved: string[] = [];
  const missingResolved: string[] = [];
  const missingCandidates: Row[] = [];
  let after: string | null = null;
  for (;;) {
    let q = db()
      .from('events')
      .select(FIELDS)
      .eq('source_id', source.id)
      .or('review_notice_due.eq.true,missing_notice_due.eq.true')
      .order('id')
      .limit(PAGE);
    if (after) q = q.gt('id', after);
    const rows = unwrap(await q, 'supabase', 'reading events to tell admins about') as unknown as Row[];
    for (const e of rows) {
      const kind = e.review_notice_due ? kindOf(e) : null;
      if (e.review_notice_due) {
        notified.push(e.id);
        if (kind) work[kind].push(e);
        else resolved.push(e.id);
      }
      if (!e.missing_notice_due) continue;
      // Listed above already, or no longer published and missing: nothing more to say.
      if (kind || e.status !== 'approved' || !e.flags.includes('missing_from_source')) {
        missingNotified.push(e.id);
        missingResolved.push(e.id);
      } else missingCandidates.push(e);
    }
    if (rows.length < PAGE) break;
    after = rows[rows.length - 1]!.id;
  }
  // One that came back in this run is unflagged as the run completes, which clears its notice too.
  const back = await readThisRun(
    runId,
    missingCandidates.map((e) => e.source_uid),
  );
  for (const e of missingCandidates) {
    if (back.has(e.source_uid)) continue;
    work.missing.push(e);
    missingNotified.push(e.id);
  }
  const total = work.created.length + work.changed.length + work.cancelled.length + work.missing.length;
  if (!total) return { emails: [], notified, missingNotified };
  // Read in id order (stable paging); listed soonest first.
  for (const list of [work.created, work.changed, work.cancelled, work.missing])
    list.sort((a, b) => a.local_start_date.localeCompare(b.local_start_date) || a.title.localeCompare(b.title));
  const content = importSummaryForAdmins(source.name, work);
  const emails = (await admins()).map((to) => queued('admin_import_summary', importSummaryKey(runId, to), to, content));
  // With nobody to email, only what was already dealt with is cleared.
  if (!emails.length) return { emails, notified: resolved, missingNotified: missingResolved };
  return { emails, notified, missingNotified };
}
