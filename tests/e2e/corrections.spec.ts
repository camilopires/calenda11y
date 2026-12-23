import type { Page } from '@playwright/test';
import { makeCorrection, pickRecord } from '../../src/lib/forms/correction.ts';
import { recordToForm, type EventFormValues } from '../../src/lib/forms/event.ts';
import { expect, expectNoAxeViolations, test } from '../a11y/fixtures.ts';
import {
  clearOutbox,
  ensureAdmin,
  inDays,
  insertPendingEvent,
  ownIp,
  sentEmails,
  service,
  signIn,
  smallTargets,
  uniq,
} from './support.ts';

/** A published event, in Portuguese so its text needs marking with its language. */
async function publishedEvent(fields: Record<string, unknown> = {}) {
  const title = `Encontro ${uniq()}`;
  const id = await insertPendingEvent(title, {
    lang: 'pt',
    status: 'approved',
    types: ['meetup'],
    flags: [],
    ...fields,
  });
  const { data } = await service().from('events').select('slug').eq('id', id).single();
  return { id, title, slug: data!.slug as string };
}

/** A correction waiting for an admin, as the report page saves it. */
async function insertCorrection(eventId: string, changes: Partial<EventFormValues>, email: string | null = null) {
  const db = service();
  const { data: event } = await db.from('events').select('*').eq('id', eventId).single();
  const saved = pickRecord(event);
  const { data, error } = await db
    .from('event_reports')
    .insert({
      event_id: eventId,
      reason: 'wrong_details',
      details: 'It says so on their website.',
      reporter_email: email,
      receipt_sent: !!email,
      correction: makeCorrection(saved, { ...recordToForm(saved), ...changes }),
    })
    .select('id')
    .single();
  if (error) throw error;
  return data.id as string;
}

const eventRow = async (id: string) => (await service().from('events').select('*').eq('id', id).single()).data!;
const reportRow = async (id: string) => (await service().from('event_reports').select('*').eq('id', id).single()).data!;
const tick = (page: Page, section: string) => page.getByRole('checkbox', { name: `Make this change (${section})` });
const overflow = (page: Page) =>
  page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);

/** Signs the admin out without losing the draft cookie, as an expired session does. */
async function expireSession(page: Page) {
  const cookies = await page.context().cookies();
  await page.context().clearCookies();
  await page.context().addCookies(cookies.filter((c) => !c.name.startsWith('sb-')));
}

test.describe('reviewing a correction', () => {
  test.beforeEach(async ({ page }) => {
    await ownIp(page);
    clearOutbox();
  });

  test('an admin approves the changes they leave ticked, with the keyboard alone', async ({ page }) => {
    const event = await publishedEvent();
    const to = `reporter-${uniq()}@example.test`;
    const id = await insertCorrection(
      event.id,
      { summary: 'Conversas curtas.', price: 'paid', start_date: inDays(40), end_date: inDays(40) },
      to,
    );
    await signIn(page, await ensureAdmin(), '/admin/reports');
    const item = page.getByRole('listitem').filter({ hasText: event.title });
    await expect(item).toContainText('Suggested corrections: Summary, When, Price');
    await expect(item.getByRole('button', { name: /Mark as dealt with/ })).toHaveCount(0);
    await item.getByRole('link', { name: `Review correction to ${event.title}` }).focus();
    await page.keyboard.press('Enter');

    await expect(page.getByRole('heading', { level: 1 })).toContainText(event.title);
    await expect(page.getByText('It says so on their website.')).toBeVisible();
    await expect(page.locator('dd [lang="pt"]', { hasText: 'Conversas curtas.' })).toBeVisible();
    for (const s of ['Summary', 'When', 'Price']) await expect(tick(page, s)).toBeChecked();
    await expectNoAxeViolations(page, 'correction review');
    expect(await smallTargets(page)).toEqual([]);

    await tick(page, 'Summary').focus();
    await page.keyboard.press('Space');
    await page.getByRole('button', { name: 'Approve ticked changes' }).focus();
    await page.keyboard.press('Enter');
    await expect(page.getByText('Correction partly approved.')).toBeVisible();
    // It changed the event, so there's no undo here.
    await expect(page.getByRole('button', { name: 'Undo' })).toHaveCount(0);

    const now = await eventRow(event.id);
    expect(now).toMatchObject({ summary: 'Added for a test.', price: 'paid', local_start_date: inDays(40) });
    expect(await reportRow(id)).toMatchObject({ outcome: 'partly_approved' });
    const mail = sentEmails().filter((m) => m.to === to);
    expect(mail).toHaveLength(1);
    expect(mail[0]!.subject).toContain('We used part of your correction');
    expect(mail[0]!.text).toContain('We changed: When, Price.');

    await page.goto(`/admin/reports/${id}`);
    await expect(page.getByText('Partly approved')).toBeVisible();
    await expect(page.getByRole('checkbox')).toHaveCount(0);
    await expectNoAxeViolations(page, 'correction dealt with');
  });

  test('declining asks for an optional reason, and can be undone', async ({ page }) => {
    const event = await publishedEvent();
    const to = `reporter-${uniq()}@example.test`;
    const id = await insertCorrection(event.id, { price: 'paid' }, to);
    await signIn(page, await ensureAdmin(), `/admin/reports/${id}`);
    await page.getByRole('button', { name: 'Decline' }).click();
    await expect(page.getByRole('heading', { name: 'Decline this correction?' })).toBeFocused();
    await expectNoAxeViolations(page, 'decline correction');
    await page.getByLabel(/^Reason/).fill('The organiser says it is free.');
    await page.getByRole('button', { name: 'Decline correction' }).click();
    await expect(page.getByText('Correction declined. The event is unchanged.')).toBeVisible();
    expect((await eventRow(event.id)).price).toBe('free');
    expect(sentEmails().find((m) => m.to === to)!.text).toContain('The organiser says it is free.');
    await page.goto('/admin/reports?show=resolved');
    await expect(page.getByText('Declined: The organiser says it is free.')).toBeVisible();
    await page.goto(`/admin/reports?done=declined&id=${id}`);
    await page.getByRole('button', { name: 'Undo' }).click();
    await expect(page.getByText('Report opened again.')).toBeVisible();
    await page.goto(`/admin/reports/${id}`);
    await expect(page.getByText('They will not be emailed about this decision.')).toBeVisible();
    await expect(tick(page, 'Price')).toBeChecked();
  });

  test('details edited since are marked and start unticked; ones that match have no tick box', async ({ page }) => {
    const event = await publishedEvent();
    const id = await insertCorrection(event.id, { summary: 'Outra.', price: 'paid', organiser: 'New Org' });
    await service().from('events').update({ summary: 'Edited since.', organiser: 'New Org' }).eq('id', event.id);
    await signIn(page, await ensureAdmin(), `/admin/reports/${id}`);
    await expect(tick(page, 'Summary')).not.toBeChecked();
    await expect(tick(page, 'Price')).toBeChecked();
    await expect(tick(page, 'Who is running it')).toHaveCount(0);
    await expect(page.getByText('The event already says this.')).toBeVisible();
    await expect(page.getByText('This has been edited since they sent it.')).toHaveCount(1);
    await expect(page.locator('dt', { hasText: 'When they sent this' })).toHaveCount(1);
    await expectNoAxeViolations(page, 'stale correction');

    await page.setViewportSize({ width: 320, height: 700 });
    expect(await overflow(page)).toBeLessThanOrEqual(0);
    expect(await smallTargets(page)).toEqual([]);
  });

  test('a correction the event already matches can only be closed', async ({ page }) => {
    const event = await publishedEvent();
    const id = await insertCorrection(event.id, { price: 'paid' });
    await service().from('events').update({ price: 'paid' }).eq('id', event.id);
    const { version } = await eventRow(event.id);
    await signIn(page, await ensureAdmin(), `/admin/reports/${id}`);
    await expect(page.getByRole('button', { name: 'Approve ticked changes' })).toHaveCount(0);
    await page.getByRole('button', { name: 'Close as already correct' }).click();
    await expect(page.getByText('Correction closed. The event already had those details.')).toBeVisible();
    expect((await eventRow(event.id)).version).toBe(version);
  });

  test('approving with nothing ticked says so, and focuses the first choice from the summary', async ({ page }) => {
    const event = await publishedEvent();
    const id = await insertCorrection(event.id, { price: 'paid' });
    await signIn(page, await ensureAdmin(), `/admin/reports/${id}`);
    await tick(page, 'Price').uncheck();
    await page.getByRole('button', { name: 'Approve ticked changes' }).click();
    await expect(page.locator('.error-summary')).toBeFocused();
    await expectNoAxeViolations(page, 'nothing ticked');
    await page.locator('.error-summary').getByRole('link').click();
    await expect(tick(page, 'Price')).toBeFocused();
    expect((await reportRow(id)).resolved_at).toBeNull();
  });

  test('an edit made while deciding is noticed, and nothing is saved', async ({ page }) => {
    const event = await publishedEvent();
    const id = await insertCorrection(event.id, { summary: 'Outra.', price: 'paid' });
    await signIn(page, await ensureAdmin(), `/admin/reports/${id}`);
    await service().from('events').update({ summary: 'Edited meanwhile.' }).eq('id', event.id);
    await page.getByRole('button', { name: 'Approve ticked changes' }).click();
    await expect(page.locator('.error-summary')).toContainText('Someone else changed this event');
    await expect(tick(page, 'Summary')).not.toBeChecked();
    await expect(tick(page, 'Price')).toBeChecked();
    expect(await eventRow(event.id)).toMatchObject({ summary: 'Edited meanwhile.', price: 'free' });
    await page.getByRole('button', { name: 'Approve ticked changes' }).click();
    await expect(page.getByText('Correction partly approved.')).toBeVisible();
    expect(await eventRow(event.id)).toMatchObject({ summary: 'Edited meanwhile.', price: 'paid' });
  });

  test('details that break a rule are explained, with a way to edit the event', async ({ page }) => {
    const event = await publishedEvent({ cfp_url: 'https://example.org/cfp', cfp_closes_on: inDays(25) });
    const id = await insertCorrection(event.id, { start_date: inDays(20), end_date: inDays(20) });
    await signIn(page, await ensureAdmin(), `/admin/reports/${id}`);
    await page.getByRole('button', { name: 'Approve ticked changes' }).click();
    await expect(page.locator('.error-summary')).toContainText('The last day to apply must be on or before the day');
    await expect(page.getByRole('link', { name: 'edit the event' })).toBeVisible();
    expect((await reportRow(id)).resolved_at).toBeNull();
  });

  test('choices and a reason come back after the session expires', async ({ page }) => {
    const event = await publishedEvent();
    const id = await insertCorrection(event.id, { summary: 'Outra.', price: 'paid' });
    const admin = await ensureAdmin();
    await signIn(page, admin, `/admin/reports/${id}`);
    await tick(page, 'Summary').uncheck();
    await expireSession(page);
    await page.getByRole('button', { name: 'Approve ticked changes' }).click();
    await expect(page).toHaveURL(/\/admin\/login\?next=.*&expired=1$/);
    await signIn(page, admin, `/admin/reports/${id}`);
    await expect(page.getByText('so we kept your choices')).toBeVisible();
    await expect(tick(page, 'Summary')).not.toBeChecked();
    await expect(tick(page, 'Price')).toBeChecked();
    expect((await reportRow(id)).resolved_at).toBeNull();

    await page.getByRole('button', { name: 'Decline' }).click();
    await page.getByLabel(/^Reason/).fill('Kept reason');
    await expireSession(page);
    await page.getByRole('button', { name: 'Decline correction' }).click();
    await signIn(page, admin, `/admin/reports/${id}`);
    await expect(page.getByText('so we kept your reason')).toBeVisible();
    await expect(page.getByLabel(/^Reason/)).toHaveValue('Kept reason');
  });

  test('is for admins only, and only for reports with a correction', async ({ page }) => {
    const event = await publishedEvent();
    const id = await insertCorrection(event.id, { price: 'paid' });
    await page.goto(`/admin/reports/${id}`);
    await expect(page).toHaveURL(/\/admin\/login/);
    await service().from('event_reports').insert({ event_id: event.id, reason: 'spam' });
    const { data: plain } = await service()
      .from('event_reports')
      .select('id')
      .eq('event_id', event.id)
      .eq('reason', 'spam')
      .single();
    await signIn(page, await ensureAdmin());
    expect((await page.request.get(`/admin/reports/${plain!.id}`)).status()).toBe(404);
  });
});
