/** The jobs calenda11y runs, and how often. Imported once by the tick endpoint. */
import { db } from '../db.ts';
import { sendOutbox } from '../email/outbox.ts';
import { runAlerts } from '../alerts/send.ts';
import { runGeocode } from '../geo/job.ts';
import { runDigest } from '../digest/send.ts';
import { runImport } from '../imports/run.ts';
import type { ImportSource } from '../imports/types.ts';
import { unwrap, unwrapMaybe } from '../result.ts';
import { registerHandler, registerJobs } from './queue.ts';
import { notifyEndedDonations } from '../sponsors/ended.ts';

const HOUR = 3600;

registerJobs(async () => {
  const sources = unwrap(
    await db().from('import_sources').select('id').eq('enabled', true),
    'supabase',
    'listing sources',
  ) as Array<{ id: string }>;
  return [
    { key: 'outbox', kind: 'outbox' as const, interval_seconds: 300 },
    { key: 'cleanup', kind: 'cleanup' as const, interval_seconds: 24 * HOUR },
    // Checked hourly; each sends at most once per period.
    { key: 'digest:weekly', kind: 'digest' as const, interval_seconds: HOUR },
    { key: 'digest:monthly', kind: 'digest' as const, interval_seconds: HOUR },
    // Alerts: instant ones each tick (about every 10 minutes); daily ones checked hourly, sent once a day.
    { key: 'alerts:instant', kind: 'alerts' as const, interval_seconds: 600 },
    { key: 'alerts:daily', kind: 'alerts' as const, interval_seconds: HOUR },
    // Event positions, at most 4 lookups a minute (OpenStreetMap's limit for scheduled jobs).
    { key: 'geocode', kind: 'geocode' as const, interval_seconds: 600 },
    ...sources.map((s) => ({ key: `import:${s.id}`, kind: 'import' as const, interval_seconds: 6 * HOUR })),
  ];
});

registerHandler('import', async (job, deadline) => {
  const id = job.key.slice('import:'.length);
  const source = unwrapMaybe(
    await db().from('import_sources').select('id,type,name,config,enabled').eq('id', id).maybeSingle(),
    'supabase',
    'reading source',
  ) as ImportSource | null;
  if (!source || !source.enabled) return { finished: true, ok: true, counts: { skipped: 'source is off or removed' } };
  const r = await runImport(source, deadline);
  return { finished: r.finished, ok: r.ok, counts: r.counts, ...(r.error && { error: r.error }) };
});

registerHandler('outbox', async (_job, deadline) => {
  const s = await sendOutbox({ limit: 500, deadline });
  return {
    finished: true,
    ok: s.failed === 0,
    counts: { ...s },
    ...(s.failed ? { error: `${s.failed} emails failed` } : {}),
  };
});

registerHandler('cleanup', async () => {
  const counts = unwrap(await db().rpc('run_cleanup'), 'supabase', 'cleaning up') as Record<string, number>;
  const digest = unwrap(await db().rpc('run_cleanup_digest'), 'supabase', 'cleaning up digest data') as Record<
    string,
    number
  >;
  const donationsEnded = await notifyEndedDonations();
  return { finished: true, ok: true, counts: { ...counts, ...digest, donations_ended: donationsEnded } };
});

registerHandler('geocode', async (_job, deadline) => {
  const r = await runGeocode(deadline);
  return { finished: r.finished, ok: true, counts: r.counts };
});

registerHandler('alerts', async (job, deadline) => {
  const r = await runAlerts(job.key === 'alerts:daily' ? 'daily' : 'instant', deadline);
  return { finished: r.finished, ok: true, counts: r.counts };
});

registerHandler('digest', async (job, deadline) => {
  const cadence = job.key === 'digest:monthly' ? 'monthly' : 'weekly';
  const r = await runDigest(cadence, deadline);
  return { finished: r.finished, ok: true, counts: r.counts };
});
