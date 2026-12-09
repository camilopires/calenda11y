/**
 * Tells donors, and admins, when a one-off donation's 12 months on the
 * sponsors page are over. No Stripe event marks this, so the daily clean-up
 * job checks. Each donation is emailed once (the database records it).
 */
import { adminEmails } from '../admin/admins.ts';
import { db } from '../db.ts';
import { addressHash, queued, sendNow } from '../email/outbox.ts';
import { sponsorEnded, sponsorEndedForAdmins } from '../email/templates.ts';
import { ServiceError, unwrap } from '../result.ts';

interface Ended {
  id: string;
  contact_email: string | null;
  amount_minor: number | null;
}

/** Returns how many donations were emailed about. Throws if any can't be, so the job shows as failed. */
export async function notifyEndedDonations({
  admins = () => adminEmails({ strict: true }),
  since,
}: {
  admins?: () => Promise<string[]>;
  /** Only donations that ended after this (the database defaults to when this feature shipped). */
  since?: Date;
} = {}): Promise<number> {
  const rows = unwrap(
    await db().rpc('donations_ended', since ? { p_since: since.toISOString() } : {}),
    'supabase',
    'listing ended donations',
  ) as Ended[];
  if (!rows.length) return 0;
  const to = await admins();
  let done = 0;
  for (const r of rows) {
    const key = `sponsor:ended:${r.id}`;
    const info = { tier: null, amount: r.amount_minor, interval: null };
    const emails = [
      ...(r.contact_email ? [queued('sponsor_ended', key, r.contact_email, sponsorEnded('donation'))] : []),
      ...to.map((a) =>
        queued('admin_sponsor_ended', `${key}:${addressHash(a)}`, a, sponsorEndedForAdmins(info, !!r.contact_email)),
      ),
    ];
    const { data, error } = await db().rpc('record_donation_ended', { p_sponsorship: r.id, p_emails: emails });
    if (error) throw new ServiceError('supabase', `recording an ended donation: ${error.message}`, error.code);
    if (data) done++;
  }
  try {
    await sendNow('sponsor:ended:');
  } catch (err) {
    console.error('[sponsors] sending ended-donation emails now failed; they will be retried', err);
  }
  return done;
}
