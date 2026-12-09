import { afterAll, describe, expect, it } from 'vitest';
import { applyPlan, planFromSession, planFromSubscription } from '../../src/lib/sponsors/sync.ts';
import { notifyEndedDonations } from '../../src/lib/sponsors/ended.ts';
import type { CheckoutSession, Subscription } from '../../src/lib/services/payments.ts';
import { rest, service } from './helpers.ts';

const db = service();
const tag = `${Date.now()}`;
const customers: string[] = [];

afterAll(async () => {
  if (customers.length) await db.from('sponsors').delete().in('stripe_customer_id', customers);
  await db.from('stripe_events').delete().like('event_id', `evt_test${tag}%`);
  await db.from('email_outbox').delete().like('to_email', `%${tag}%`);
});

const customer = (n: number) => {
  const id = `cus_t${tag}${n}`;
  customers.push(id);
  return id;
};
const evt = (n: number, type = 'customer.subscription.updated') => ({ id: `evt_test${tag}${n}`, type });

const sub = (o: Partial<Subscription> & { customer: string }): Subscription => ({
  // The whole customer id: its last digits alone can repeat (tag ending in 2 + customer 2 = customer 22).
  id: `sub_${o.customer}`,
  status: 'active',
  lookup_key: 'c11y_bronze_month',
  period_end: Math.floor(Date.now() / 1000) + 30 * 86400,
  amount: 2500,
  currency: 'gbp',
  customer_email: null,
  ...o,
});

async function sponsorshipOf(cust: string) {
  const { data } = await db
    .from('sponsors')
    .select('id, sponsorships(stripe_status, tier, paid, active_until, kind)')
    .eq('stripe_customer_id', cust)
    .single();
  return data!;
}

describe('apply_stripe_sync', () => {
  it('handles each webhook event once, even when delivered twice at the same time', async () => {
    const c = customer(1);
    const plan = planFromSubscription(sub({ customer: c }), new Date());
    const results = await Promise.all([applyPlan(plan, evt(1)), applyPlan(plan, evt(1))]);
    expect(results.sort()).toEqual(['applied', 'duplicate']);
    expect((await sponsorshipOf(c)).sponsorships).toHaveLength(1);
  });

  it('never lets an older snapshot overwrite a newer one (events out of order)', async () => {
    const c = customer(2);
    const s = sub({ customer: c });
    // Deleted arrives (and is fetched) first...
    await applyPlan(planFromSubscription({ ...s, status: 'canceled' }, new Date('2027-01-02T00:00:00Z')), evt(2));
    // ...then an older "updated" snapshot shows up late.
    await applyPlan(planFromSubscription({ ...s, status: 'active' }, new Date('2027-01-01T00:00:00Z')), evt(3));
    const [row] = (await sponsorshipOf(c)).sponsorships;
    expect(row).toMatchObject({ stripe_status: 'canceled', paid: false });
  });

  it('a Checkout completion does not overwrite the subscription state', async () => {
    const c = customer(3);
    const s = sub({ customer: c, status: 'past_due' });
    await applyPlan(planFromSubscription(s, new Date()), evt(4));
    const session: CheckoutSession = {
      id: `cs_t${tag}3`,
      mode: 'subscription',
      status: 'complete',
      payment_status: 'paid',
      customer: c,
      customer_email: `s3-${tag}@example.test`,
      subscription: s.id,
      amount_total: 2500,
      currency: 'gbp',
      client_reference_id: null,
      metadata: { tier: 'bronze', interval: 'month' },
    };
    await applyPlan(planFromSession(session, new Date()), evt(5, 'checkout.session.completed'));
    const row = await sponsorshipOf(c);
    expect(row.sponsorships[0]).toMatchObject({ stripe_status: 'past_due' });
    const { data } = await db.from('sponsors').select('contact_email').eq('stripe_customer_id', c).single();
    expect(data!.contact_email).toBe(`s3-${tag}@example.test`);
    const { data: mail } = await db
      .from('email_outbox')
      .select('subject')
      .eq('dedupe_key', `sponsor:welcome:${session.id}`);
    expect(mail).toEqual([{ subject: 'Thank you for sponsoring calenda11y' }]);
  });

  it('a one-off donation keeps its first 12 months even if repeated later', async () => {
    const c = customer(4);
    const session: CheckoutSession = {
      id: `cs_t${tag}4`,
      mode: 'payment',
      status: 'complete',
      payment_status: 'paid',
      customer: c,
      customer_email: null,
      subscription: null,
      amount_total: 1000,
      currency: 'gbp',
      client_reference_id: null,
      metadata: {},
    };
    await applyPlan(planFromSession(session, new Date('2027-01-01T00:00:00Z')));
    await applyPlan(planFromSession(session, new Date('2027-06-01T00:00:00Z')));
    const [row] = (await sponsorshipOf(c)).sponsorships;
    expect(row!.active_until).toBe('2028-01-01T00:00:00+00:00');
  });
});

describe('public_sponsors', () => {
  it('lists only approved profiles with a sponsorship that counts, at their best tier', async () => {
    const active = customer(5);
    const cancelled = customer(6);
    await applyPlan(planFromSubscription(sub({ customer: active, lookup_key: 'c11y_gold_year' }), new Date()));
    await applyPlan(planFromSubscription(sub({ customer: cancelled, status: 'canceled' }), new Date()));
    await db
      .from('sponsors')
      .update({ approved_name: `Active ${tag}` })
      .eq('stripe_customer_id', active);
    await db
      .from('sponsors')
      .update({ approved_name: `Cancelled ${tag}` })
      .eq('stripe_customer_id', cancelled);
    const { data } = await db.from('public_sponsors').select('name, tier').like('name', `%${tag}`);
    expect(data).toEqual([{ name: `Active ${tag}`, tier: 'gold' }]);
  });

  it('is not readable with the anon key, and nor are payment details', async () => {
    for (const name of [
      'public_sponsors',
      'sponsors',
      'sponsorships',
      'stripe_events',
      'sponsorship_attempts',
      'tokens',
    ]) {
      const res = await rest(`${name}?select=*&limit=1`);
      expect([401, 403, 404], name).toContain(res.status);
    }
  });

  it('does not expose payment ids through the view', async () => {
    const { error } = await db.from('public_sponsors').select('stripe_customer_id').limit(1);
    expect(error?.message).toMatch(/does not exist/);
  });
});

describe('sponsor notices', () => {
  const admin = `admin-${tag}@example.test`;
  const admins = [admin];
  const outbox = async (like: string) =>
    ((await db.from('email_outbox').select('kind, to_email, dedupe_key').like('dedupe_key', like)).data ?? []).map(
      (m) => `${m.kind} ${m.to_email}`,
    );
  const paidSession = (c: string, subId: string | null, n: number): CheckoutSession => ({
    id: `cs_t${tag}n${n}`,
    mode: subId ? 'subscription' : 'payment',
    status: 'complete',
    payment_status: 'paid',
    customer: c,
    customer_email: `giver${n}-${tag}@example.test`,
    subscription: subId,
    amount_total: 2500,
    currency: 'gbp',
    client_reference_id: null,
    metadata: subId ? { tier: 'bronze', interval: 'month' } : {},
  });

  it('tell admins about a new sponsor once, whichever of the thanks page and the webhook is first', async () => {
    for (const [n, thanksFirst] of [
      [20, true],
      [21, false],
    ] as const) {
      const c = customer(n);
      const session = paidSession(c, null, n);
      const thanks = () => applyPlan(planFromSession(session, new Date()));
      const webhook = () =>
        applyPlan(planFromSession(session, new Date(), admins), evt(n, 'checkout.session.completed'));
      if (thanksFirst) await thanks().then(webhook);
      else await webhook().then(thanks);
      expect(await outbox(`sponsor:new:${session.id}:%`)).toEqual([`admin_sponsor_new ${admin}`]);
    }
  });

  it('email a failed payment before Checkout has saved an address, once per billing period', async () => {
    const c = customer(22);
    const to = `late-${tag}@example.test`;
    const s = sub({ customer: c, status: 'past_due', customer_email: to });
    await applyPlan(planFromSubscription(s, new Date(), admins), evt(22));
    await applyPlan(planFromSubscription(s, new Date(), admins), evt(23));
    expect((await outbox(`sponsor:payment-failed:${s.id}:%`)).sort()).toEqual(
      [`admin_sponsor_payment_failed ${admin}`, `sponsor_payment_failed ${to}`].sort(),
    );
    // The sponsor page sends management links to the saved address: the same one.
    const { data: saved } = await db.from('sponsors').select('contact_email').eq('stripe_customer_id', c).single();
    expect(saved!.contact_email).toBe(to);
    const next = { ...s, period_end: s.period_end! + 30 * 86400 };
    await applyPlan(planFromSubscription(next, new Date(), admins), evt(24));
    expect(await outbox(`sponsor:payment-failed:${s.id}:%`)).toHaveLength(4);
  });

  it('email an ended sponsorship once, even after the outbox is cleaned up', async () => {
    const c = customer(25);
    const to = `ended-${tag}@example.test`;
    const s = sub({ customer: c, status: 'canceled', customer_email: to });
    await applyPlan(planFromSubscription(s, new Date(), admins), evt(25));
    expect(await outbox(`sponsor:ended:${s.id}%`)).toHaveLength(2);
    await db.from('email_outbox').delete().like('dedupe_key', `sponsor:ended:${s.id}%`);
    await applyPlan(planFromSubscription(s, new Date(), admins), evt(26));
    expect(await outbox(`sponsor:ended:${s.id}%`)).toEqual([]);
  });

  it('send nothing for an older snapshot that arrives late', async () => {
    const c = customer(27);
    const s = sub({ customer: c, customer_email: `stale-${tag}@example.test` });
    await applyPlan(planFromSubscription(s, new Date('2027-01-02T00:00:00Z'), admins), evt(27));
    await applyPlan(
      planFromSubscription({ ...s, status: 'past_due' }, new Date('2027-01-01T00:00:00Z'), admins),
      evt(28),
    );
    expect(await outbox(`sponsor:payment-failed:${s.id}:%`)).toEqual([]);
  });

  it("email a donation's end once, only when it ended since the given date", async () => {
    const recent = customer(29);
    const old = customer(30);
    const day = 86_400_000;
    // Listed for 365 days from these dates.
    await applyPlan(planFromSession(paidSession(recent, null, 29), new Date(Date.now() - 367 * day)));
    await applyPlan(planFromSession(paidSession(old, null, 30), new Date(Date.now() - 400 * day)));
    const since = new Date(Date.now() - 10 * day);
    await notifyEndedDonations({ admins: async () => admins, since });
    await notifyEndedDonations({ admins: async () => admins, since });
    const sent = (
      await db
        .from('email_outbox')
        .select('kind, to_email')
        .in('kind', ['sponsor_ended', 'admin_sponsor_ended'])
        .like('dedupe_key', 'sponsor:ended:%')
        .not('dedupe_key', 'like', 'sponsor:ended:sub_%')
    ).data!.filter((m) => m.to_email.includes(tag));
    expect(sent.map((m) => `${m.kind} ${m.to_email}`).sort()).toEqual(
      [`admin_sponsor_ended ${admin}`, `sponsor_ended giver29-${tag}@example.test`].sort(),
    );
  });

  it('still finds a donation whose email was missed for over a week, but none from before the change', async () => {
    const ids = async (since?: string) =>
      ((await db.rpc('donations_ended', since ? { p_since: since } : {})).data as Array<{ id: string }>).map(
        (r) => r.id,
      );
    const { data: oldRow } = await db
      .from('sponsorships')
      .select('id, sponsors!inner(stripe_customer_id)')
      .eq('sponsors.stripe_customer_id', `cus_t${tag}30`)
      .single();
    // It ended 35 days ago: before the rollout, so not by default.
    expect(await ids()).not.toContain(oldRow!.id);
    expect(await ids(new Date(Date.now() - 60 * 86_400_000).toISOString())).toContain(oldRow!.id);
  });
});
