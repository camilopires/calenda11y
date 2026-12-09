import type { APIRoute } from 'astro';
import { env } from '../../../lib/env';
import { runProblemAlertsWithin } from '../../../lib/admin/problemAlerts';

import { runTick } from '../../../lib/jobs/queue';
import '../../../lib/jobs/handlers';
import { safeEqual } from '../../../lib/security/tokens';

/** At most this long on problem alerts, leaving the rest of the request for jobs. */
const ALERTS_MS = 8_000;

/**
 * The scheduler's entry point: pg_cron (POST) or Vercel Cron (GET), each with
 * "Authorization: Bearer <CRON_SECRET>".
 */
const handle: APIRoute = async ({ request }) => {
  const auth = request.headers.get('authorization') ?? '';
  const expected = `Bearer ${env().CRON_SECRET}`;
  if (!safeEqual(auth, expected)) {
    return new Response(JSON.stringify({ error: 'unauthorised' }), {
      status: 401,
      headers: { 'Content-Type': 'application/json' },
    });
  }
  // Before the jobs, so a tick that fails can't skip it; the outbox job below
  // sends what it queues. Both share the request's 45 seconds.
  const started = Date.now();
  let problemAlerts = 'failed';
  try {
    problemAlerts = await runProblemAlertsWithin(ALERTS_MS);
  } catch (err) {
    console.error('[cron] checking for problems to email admins about failed', err);
  }
  const budgetMs = 45_000 - (Date.now() - started);
  const summary = { problemAlerts, ...(await runTick({ budgetMs })) };
  return new Response(JSON.stringify(summary), {
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
  });
};

export const GET = handle;
export const POST = handle;
