/**
 * Turning Stripe objects into sponsor records.
 *
 * Webhook events arrive in any order and can repeat, so we never use the
 * event's own copy of an object: the caller fetches the current version
 * from Stripe, and this works out what to save from that. The database
 * function apply_stripe_sync then saves it in one transaction.
 */
import { randomToken, sha256 } from '../security/tokens.ts';
import { db } from '../db.ts';
import { env } from '../env.ts';
import { addressHash, queued, sendNow, type QueuedEmail } from '../email/outbox.ts';
import {
  sponsorEnded,
  sponsorEndedForAdmins,
  sponsorNewForAdmins,
  sponsorPaymentFailed,
  sponsorPaymentFailedForAdmins,
  sponsorWelcome,
  type SponsorshipInfo,
} from '../email/templates.ts';
import type { EmailContent } from '../email/render.ts';
import { ServiceError } from '../result.ts';
import type { CheckoutSession, Subscription } from '../services/payments.ts';
import { DONATION_LISTING_DAYS, TIERS, fromLookupKey, isTier } from './tiers.ts';

/** Subscription statuses that keep a sponsor listed. past_due is a grace period while Stripe retries. */
export const LISTED_STATUSES = new Set(['active', 'trialing', 'past_due']);
/**
 * Statuses that end a sponsorship that was paid for. incomplete_expired is a
 * first payment that never went through, so nothing had started.
 */
const ENDED_STATUSES = new Set(['canceled', 'unpaid']);

export interface SyncPayload {
  customer_id: string;
  email: string | null;
  attempt_id?: string;
  profile_token_hash?: string;
  sponsorship: {
    kind: 'subscription' | 'one_off';
    tier: string;
    interval: string | null;
    subscription_id: string | null;
    session_id: string | null;
    status: string;
    paid: boolean;
    amount_minor: number | null;
    currency: string | null;
    active_until: string | null;
    observed_at: string;
  };
  /** Queued every time (repeats are deduplicated by key). */
  emails: QueuedEmail[];
  /**
   * Queued only when this snapshot is saved (not an older one arriving late),
   * and each only once per subscription, or per billing period for failed
   * payments; the database keeps track (apply_stripe_sync).
   */
  notices?: {
    payment_failed?: { period_end: string; emails: QueuedEmail[] };
    ended?: { emails: QueuedEmail[] };
  };
}

/** Emails to admins, keyed per admin under `prefix`. */
const toAdmins = (admins: string[], kind: string, prefix: string, content: EmailContent) =>
  admins.map((to) => queued(kind, `${prefix}:${addressHash(to)}`, to, content));

export type Plan =
  { action: 'save'; payload: SyncPayload; profileToken?: string } | { action: 'ignore'; reason: string };

/** What to save for a Checkout session (one-off donations, and the start of subscriptions). */
export function planFromSession(s: CheckoutSession, now: Date, admins: string[] = []): Plan {
  if (!s.customer) return { action: 'ignore', reason: 'The session has no customer yet' };
  if (s.status !== 'complete') return { action: 'ignore', reason: `The session is ${s.status}` };
  const attempt =
    s.client_reference_id && /^[0-9a-f-]{36}$/.test(s.client_reference_id) ? s.client_reference_id : undefined;
  // A delayed payment method can complete Checkout before the money arrives:
  // only a paid session counts.
  const paid = s.payment_status === 'paid' || s.payment_status === 'no_payment_required';
  const token = paid ? randomToken() : undefined;
  const profileLink = token ? new URL(`/sponsor/profile?token=${token}`, env().SITE_URL).href : '';
  const emails =
    token && s.customer_email
      ? [
          queued(
            'sponsor_welcome',
            `sponsor:welcome:${s.id}`,
            s.customer_email,
            sponsorWelcome(profileLink, s.mode === 'subscription'),
          ),
        ]
      : [];
  if (paid) {
    const tier = s.mode === 'subscription' && isTier(s.metadata.tier) ? TIERS[s.metadata.tier].name : null;
    const interval = s.metadata.interval === 'year' ? 'year' : 'month';
    const info: SponsorshipInfo = { tier, amount: s.amount_total, interval: tier ? interval : null };
    emails.push(...toAdmins(admins, 'admin_sponsor_new', `sponsor:new:${s.id}`, sponsorNewForAdmins(info)));
  }

  if (s.mode === 'subscription') {
    if (!s.subscription) return { action: 'ignore', reason: 'The session has no subscription' };
    // The subscription's own state comes from its events; this only records
    // the customer, the attempt and the welcome email.
    return {
      action: 'save',
      ...(token && { profileToken: token }),
      payload: {
        customer_id: s.customer,
        email: s.customer_email,
        ...(attempt && { attempt_id: attempt }),
        ...(token && { profile_token_hash: sha256(token) }),
        sponsorship: {
          kind: 'subscription',
          tier: s.metadata.tier ?? 'supporter',
          interval: s.metadata.interval || 'month',
          subscription_id: s.subscription,
          session_id: s.id,
          status: paid ? 'active' : 'incomplete',
          paid,
          amount_minor: s.amount_total,
          currency: s.currency,
          active_until: null,
          // Older than any fetched subscription, so the subscription's own state wins.
          observed_at: new Date(0).toISOString(),
        },
        emails,
      },
    };
  }

  return {
    action: 'save',
    ...(token && { profileToken: token }),
    payload: {
      customer_id: s.customer,
      email: s.customer_email,
      ...(attempt && { attempt_id: attempt }),
      ...(token && { profile_token_hash: sha256(token) }),
      sponsorship: {
        kind: 'one_off',
        tier: 'donation',
        interval: null,
        subscription_id: null,
        session_id: s.id,
        status: s.payment_status,
        paid,
        amount_minor: s.amount_total,
        currency: s.currency,
        active_until: paid ? new Date(now.getTime() + DONATION_LISTING_DAYS * 86_400_000).toISOString() : null,
        observed_at: now.toISOString(),
      },
      emails,
    },
  };
}

/** What to save for a subscription, from its current state at Stripe. */
export function planFromSubscription(sub: Subscription, now: Date, admins: string[] = []): Plan {
  const plan = fromLookupKey(sub.lookup_key);
  if (!plan) return { action: 'ignore', reason: `Unknown price ${sub.lookup_key ?? '(none)'}` };
  const info: SponsorshipInfo = { tier: TIERS[plan.tier].name, amount: sub.amount, interval: plan.interval };
  const to = sub.customer_email ?? null;
  const notices: NonNullable<SyncPayload['notices']> = {};
  if (sub.status === 'past_due') {
    const key = `sponsor:payment-failed:${sub.id}:${sub.period_end ?? 0}`;
    notices.payment_failed = {
      period_end: new Date((sub.period_end ?? 0) * 1000).toISOString(),
      emails: [
        ...(to ? [queued('sponsor_payment_failed', key, to, sponsorPaymentFailed())] : []),
        ...toAdmins(admins, 'admin_sponsor_payment_failed', key, sponsorPaymentFailedForAdmins(info, !!to)),
      ],
    };
  }
  if (ENDED_STATUSES.has(sub.status)) {
    const key = `sponsor:ended:${sub.id}`;
    notices.ended = {
      emails: [
        ...(to ? [queued('sponsor_ended', key, to, sponsorEnded('subscription'))] : []),
        ...toAdmins(admins, 'admin_sponsor_ended', key, sponsorEndedForAdmins(info, !!to)),
      ],
    };
  }
  return {
    action: 'save',
    payload: {
      customer_id: sub.customer,
      // Stripe's current address: the one notices go to, and the one the sponsor page sends links to.
      email: to,
      sponsorship: {
        kind: 'subscription',
        tier: plan.tier,
        interval: plan.interval,
        subscription_id: sub.id,
        session_id: null,
        status: sub.status,
        paid: LISTED_STATUSES.has(sub.status),
        amount_minor: sub.amount,
        currency: sub.currency,
        active_until: sub.period_end ? new Date(sub.period_end * 1000).toISOString() : null,
        observed_at: now.toISOString(),
      },
      emails: [],
      ...(Object.keys(notices).length && { notices }),
    },
  };
}

/** Saves a plan. Returns 'duplicate' when this webhook event was already handled. */
export async function applyPlan(
  plan: Plan,
  event?: { id: string; type: string },
): Promise<'applied' | 'duplicate' | 'ignored'> {
  if (plan.action === 'ignore') {
    // Still record the event, so a repeat delivery doesn't do the work again.
    if (event) {
      const r = await db()
        .from('stripe_events')
        .upsert({ event_id: event.id, type: event.type }, { onConflict: 'event_id', ignoreDuplicates: true })
        .select('event_id');
      if (r.error)
        throw new ServiceError('supabase', `recording ignored Stripe event: ${r.error.message}`, r.error.code);
    }
    return 'ignored';
  }
  const { data, error } = await db().rpc('apply_stripe_sync', {
    p_event_id: event?.id ?? null,
    p_event_type: event?.type ?? 'sync',
    p: plan.payload,
  });
  if (error) throw new ServiceError('supabase', `saving Stripe state: ${error.message}`, error.code);
  const n = plan.payload.notices;
  const any = plan.payload.emails.length || n?.payment_failed?.emails.length || n?.ended?.emails.length;
  if (data === 'applied' && any) {
    try {
      await sendNow('sponsor:');
    } catch (err) {
      console.error('[sponsors] sending emails now failed; they will be retried', err);
    }
  }
  return data as 'applied' | 'duplicate';
}
