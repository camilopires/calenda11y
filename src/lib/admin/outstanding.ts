/**
 * How much is waiting for an admin: the numbers beside "Review queue" and
 * "Reports" in the admin navigation. Callers must have passed requireAdmin().
 */
import { db } from '../db.ts';
import { ServiceError } from '../result.ts';

export interface Outstanding {
  /** Null when it couldn't be counted, so a failure never looks like nothing to do. */
  queue: number | null;
  reports: number | null;
}

type CountResult = PromiseLike<{ count: number | null; error: { message: string; code?: string } | null }>;

async function exact(what: string, query: CountResult): Promise<number | null> {
  try {
    const { count, error } = await query;
    // A total the server doesn't know comes back as null or NaN.
    if (error || !Number.isInteger(count))
      throw new ServiceError('supabase', `counting ${what}: ${error?.message || 'no total returned'}`, error?.code);
    return count;
  } catch (err) {
    console.error(`[outstanding] counting ${what} failed`, err);
    return null;
  }
}

export async function outstanding(): Promise<Outstanding> {
  const [queue, reports] = await Promise.all([
    // Each event once, though it can be in several of the queue's lists.
    // Published events only missing from their source are left out: an admin
    // who checks one and keeps it can't clear that flag.
    exact(
      'events to review',
      db()
        .from('events')
        .select('id', { count: 'exact', head: true })
        .or('status.eq.pending,pending_changes.not.is.null,and(status.eq.approved,flags.cs.{cancel_requested})'),
    ),
    exact(
      'open reports',
      db().from('event_reports').select('id', { count: 'exact', head: true }).is('resolved_at', null),
    ),
  ]);
  return { queue, reports };
}
