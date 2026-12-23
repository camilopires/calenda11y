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
    await page.goto('/admin/reports?done=not-reopened');
    await expect(page.locator('.notice--important', { hasText: "can't be opened again" })).toBeFocused();
    expect((await page.request.get(`/admin/reports/${plain!.id}`)).status()).toBe(404);
  });
});

test.describe('suggesting a correction', () => {
  test.beforeEach(async ({ page }) => {
    await ownIp(page);
    clearOutbox();
  });

  const choose = async (page: Page, reason: RegExp, details = '', email = '') => {
    await page.getByRole('radio', { name: reason }).check();
    if (details) await page.getByLabel(/^Details/).fill(details);
    await page.getByLabel(/^Your email address/).fill(email);
    await page.getByRole('button', { name: 'Continue' }).click();
  };
  const WRONG = /Some details are wrong/;
  const reportsFor = async (eventId: string) =>
    (await service().from('event_reports').select('*').eq('event_id', eventId)).data!;

  test('from the event page to the site, once an admin approves it', async ({ page }) => {
    await ensureAdmin();
    // The whole suite shares the hourly limit on notices to admins, and this test needs one.
    await service().from('rate_limits').delete().like('bucket', 'admin-notify:%');
    const event = await publishedEvent();
    const to = `reporter-${uniq()}@example.test`;
    await page.goto(`/events/${event.slug}`);
    await page.getByRole('link', { name: 'Report a problem or suggest a correction' }).click();
    await choose(page, WRONG, '', to);

    await expect(page.getByRole('heading', { name: 'Correct the details' })).toBeFocused();
    await expect(page.getByLabel('Event name')).toHaveValue(event.title);
    // The event's own words are marked with its language; our labels aren't.
    for (const own of ['Event name', 'Summary', /^More details/, /^Who is running it/, /^Access details/])
      await expect(page.getByLabel(own)).toHaveAttribute('lang', 'pt');
    await expect(page.getByLabel(/^Event website/)).not.toHaveAttribute('lang');
    await expectNoAxeViolations(page, 'correct the details');
    expect(await smallTargets(page)).toEqual([]);
    await page.getByLabel('Summary').fill('Conversas curtas.');
    await page.getByLabel('Start time').fill('10:30');
    await page.getByRole('button', { name: 'Continue' }).focus();
    await page.keyboard.press('Enter');

    await expect(page.getByRole('heading', { name: 'Check your correction' })).toBeFocused();
    await expect(page.locator('.correction h3')).toHaveText(['Summary', 'When']);
    await expect(page.locator('.correction [lang="pt"]')).toHaveText(['Added for a test.', 'Conversas curtas.']);
    await expect(page.locator('abbr[title]', { hasText: 'UTC' }).first()).toBeVisible();
    await expectNoAxeViolations(page, 'check your correction');
    expect(await smallTargets(page)).toEqual([]);
    await page.getByRole('button', { name: 'Send correction' }).focus();
    await page.keyboard.press('Enter');
    await expect(page.getByRole('heading', { name: 'Correction sent' })).toBeVisible();
    await expect(page.locator('.notice--success')).toBeFocused();
    await expectNoAxeViolations(page, 'correction sent');

    // Nothing has changed yet, and admins got a link to it.
    expect((await eventRow(event.id)).summary).toBe('Added for a test.');
    const [report] = await reportsFor(event.id);
    expect(sentEmails().find((m) => m.to === to)!.subject).toContain('We got your report');
    const notice = sentEmails().find((m) => m.subject.startsWith('Correction suggested'))!;
    expect(notice.text).toContain('They corrected: Summary, When.');
    expect(notice.text).toContain(`/admin/reports/${report!.id}`);

    await signIn(page, await ensureAdmin(), `/admin/reports/${report!.id}`);
    await page.getByRole('button', { name: 'Approve ticked changes' }).click();
    await expect(page.getByText('Correction approved.')).toBeVisible();
    await page.goto(`/events/${event.slug}`);
    await expect(page.getByText('Conversas curtas.').first()).toBeVisible();
    await expect(page.getByText(/10:30 to 11:00/).first()).toBeVisible();
    expect(sentEmails().some((m) => m.to === to && m.subject.startsWith('Your correction is live'))).toBe(true);
  });

  test('works without JavaScript, and changing an answer keeps everything else', async ({ browser, baseURL }) => {
    const event = await publishedEvent();
    const context = await browser.newContext({ javaScriptEnabled: false, baseURL: baseURL! });
    const page = await context.newPage();
    await ownIp(page);
    await page.goto(`/report/${event.slug}`);
    await choose(page, WRONG, '', 'first@example.test');
    await page.getByLabel('Summary').fill('Conversas curtas.');
    await page.getByRole('radio', { name: 'No, people need to pay' }).check();
    await page.getByRole('button', { name: 'Continue' }).click();

    // Back to the corrections, then to the first page, and forward again.
    await page.getByRole('button', { name: 'Change summary' }).click();
    await expect(page.getByLabel('Summary')).toHaveValue('Conversas curtas.');
    await page.getByLabel('Summary').fill('Conversas longas.');
    await page.getByRole('button', { name: 'Continue' }).click();
    await page.getByRole('button', { name: 'Change your email address' }).click();
    await page.getByLabel(/^Your email address/).fill('second@example.test');
    await page.getByRole('button', { name: 'Continue' }).click();
    await expect(page.getByLabel('Summary')).toHaveValue('Conversas longas.');
    await expect(page.getByRole('radio', { name: 'No, people need to pay' })).toBeChecked();
    await page.getByRole('button', { name: 'Continue' }).click();
    await page.getByRole('button', { name: 'Send correction' }).click();
    await expect(page.getByRole('heading', { name: 'Correction sent' })).toBeVisible();
    const [report] = await reportsFor(event.id);
    expect(report).toMatchObject({ details: null, reporter_email: 'second@example.test' });
    expect(report!.correction.sections).toEqual(['summary', 'price']);
    expect(report!.correction.after.summary).toBe('Conversas longas.');
    await context.close();
  });

  for (const javaScriptEnabled of [true, false])
    test(`only problems that need describing ask for details, ${javaScriptEnabled ? 'with' : 'without'} JavaScript`, async ({
      browser,
      baseURL,
    }) => {
      const event = await publishedEvent();
      const context = await browser.newContext({ javaScriptEnabled, baseURL: baseURL! });
      const page = await context.newPage();
      await page.goto(`/report/${event.slug}`);
      const details = page.getByLabel(/^Details/);
      await expect(details).toBeVisible();
      for (const [reason, shown] of [
        [WRONG, false],
        [/cancelled or moved/, true],
        [/access information is wrong/, false],
        [/Something else/, true],
      ] as const) {
        await page.getByRole('radio', { name: reason }).check();
        await expect(details).toBeVisible({ visible: shown });
      }
      // An error about the box keeps it on the page, so the link to it works.
      await page.getByRole('button', { name: 'Continue' }).click();
      await page.getByRole('radio', { name: WRONG }).check();
      await page.locator('.error-summary').getByRole('link').click();
      await expect(details).toBeInViewport();
      await context.close();
    });

  test("text typed before choosing to correct isn't sent, but is there if they describe it after all", async ({
    page,
  }) => {
    const event = await publishedEvent();
    await page.goto(`/report/${event.slug}`);
    // Too long, which must not cause an error about a box they can't see.
    await page.getByLabel(/^Details/).evaluate((el: HTMLTextAreaElement) => (el.value = 'x'.repeat(2001)));
    await choose(page, WRONG);
    await expect(page.getByRole('heading', { name: 'Correct the details' })).toBeVisible();
    await page.goto(`/report/${event.slug}`);
    await page.getByLabel(/^Details/).fill('Typed first.');
    await choose(page, WRONG);
    await page.getByRole('button', { name: 'Describe the problem instead' }).click();
    await expect(page.getByText('Typed first.')).toBeVisible();
    await page.getByRole('button', { name: 'Change details' }).click();
    await page.getByRole('button', { name: 'Correct the details instead' }).click();
    await page.getByLabel('Summary').fill('Conversas curtas.');
    await page.getByRole('button', { name: 'Continue' }).click();
    await expect(page.getByRole('heading', { name: 'Check your correction' })).toBeVisible();
    await expect(page.getByText('Typed first.')).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Change details' })).toHaveCount(0);
    await page.getByRole('button', { name: 'Send correction' }).click();
    await expect(page.getByRole('heading', { name: 'Correction sent' })).toBeVisible();
    expect((await reportsFor(event.id))[0]).toMatchObject({ details: null });
  });

  test('sending the form unchanged asks for a change or a description', async ({ page }) => {
    const event = await publishedEvent();
    await page.goto(`/report/${event.slug}`);
    await choose(page, WRONG);
    await page.getByRole('button', { name: 'Continue' }).click();
    await expect(page.locator('.error-summary')).toBeFocused();
    await expect(page.locator('.error-summary')).toContainText("You haven't changed anything");
    await expect(page).toHaveTitle(/^Error: /);
    await expectNoAxeViolations(page, 'nothing corrected');
  });

  test('someone who does not know the right details can describe the problem instead', async ({ page }) => {
    const event = await publishedEvent();
    await page.goto(`/report/${event.slug}`);
    await choose(page, /access information is wrong/);
    await page.getByRole('button', { name: 'Describe the problem instead' }).click();
    // Choosing this isn't a mistake, so there's no error until they leave it empty.
    await expect(page.getByRole('heading', { name: 'Describe the problem' })).toBeFocused();
    await expect(page.locator('.error-summary')).toHaveCount(0);
    await expect(page.getByLabel(/^Details/)).toHaveAttribute('required', '');
    await expectNoAxeViolations(page, 'describe the problem');
    await page.getByRole('button', { name: 'Continue' }).click();
    await expect(page.locator('.error-summary')).toContainText('Tell us what is wrong');
    await page.locator('.error-summary').getByRole('link').click();
    await expect(page.getByLabel(/^Details/)).toBeFocused();
    await page.getByLabel(/^Details/).fill('The lift is broken.');
    await page.getByRole('button', { name: 'Continue' }).click();
    await expect(page.getByRole('heading', { name: 'Check your report' })).toBeVisible();
    // They can still change their mind, and back again.
    await page.getByRole('button', { name: 'Change details' }).click();
    await page.getByRole('button', { name: 'Correct the details instead' }).click();
    await expect(page.getByRole('heading', { name: 'Correct the details' })).toBeVisible();
    await page.getByRole('button', { name: 'Describe the problem instead' }).click();
    await page.getByRole('button', { name: 'Send report' }).click();
    await expect(page.getByRole('heading', { name: 'Report sent' })).toBeVisible();
    const [report] = await reportsFor(event.id);
    expect(report).toMatchObject({ reason: 'access_problem', details: 'The lift is broken.', correction: null });
  });

  test('mistakes in the corrected details are explained', async ({ page }) => {
    const event = await publishedEvent({ cfp_url: 'https://example.org/cfp', cfp_closes_on: inDays(25) });
    await page.goto(`/report/${event.slug}`);
    await choose(page, WRONG);
    await page.getByLabel('Event name').fill('');
    await page.getByLabel('Date', { exact: true }).fill(inDays(20));
    await page.getByRole('button', { name: 'Continue' }).click();
    const summary = page.locator('.error-summary');
    await expect(summary.getByRole('link')).toHaveCount(2);
    await expect(summary).toContainText('Enter the name of the event');
    await summary.getByRole('link', { name: /last day to apply/ }).click();
    await expect(page.getByLabel(/^Last day to apply/)).toBeFocused();
  });

  test("an incomplete import can be corrected without filling in what's missing", async ({ page }) => {
    const event = await publishedEvent({
      organiser: null,
      url: null,
      types: [],
      timezone: 'Asia/Calcutta',
      format: 'in_person',
      country_code: 'IN',
      city: null,
    });
    await page.goto(`/report/${event.slug}`);
    await choose(page, WRONG);
    // Only what the event already has is required, and its time zone is kept.
    await expect(page.getByLabel('Event name')).toHaveAttribute('required', '');
    for (const missing of [/^Who is running it/, /^Event website/, /^Town or city/])
      await expect(page.getByLabel(missing)).not.toHaveAttribute('required');
    await expect(page.getByLabel(/^Time zone/)).toHaveValue('Asia/Calcutta');
    await page.getByLabel('Summary').fill('Conversas curtas.');
    await page.getByLabel(/^Venue and address/).fill('Community Hall');
    await page.getByRole('button', { name: 'Continue' }).click();
    await expect(page.locator('.correction h3')).toHaveText(['Summary', 'Where']);
  });

  test('an online event that is now in person needs a place', async ({ page }) => {
    const event = await publishedEvent();
    await page.goto(`/report/${event.slug}`);
    await choose(page, WRONG);
    await page.getByRole('radio', { name: 'In person', exact: true }).check();
    await expect(page.getByLabel(/^Town or city/)).toHaveAttribute('required', '');
    await page.getByRole('button', { name: 'Continue' }).click();
    await expect(page.locator('.error-summary')).toContainText('Choose the country the event is in');
  });

  test("an admin's edit made meanwhile isn't mistaken for the person's correction", async ({ page }) => {
    const event = await publishedEvent();
    await page.goto(`/report/${event.slug}`);
    await choose(page, WRONG);
    await service().from('events').update({ organiser: 'Edited meanwhile' }).eq('id', event.id);
    await page.getByLabel('Summary').fill('Conversas curtas.');
    await page.getByRole('button', { name: 'Continue' }).click();
    await expect(page.locator('.correction h3')).toHaveText(['Summary']);
  });

  test('the form reflows at 320px', async ({ page }) => {
    const event = await publishedEvent();
    await page.setViewportSize({ width: 320, height: 700 });
    await page.goto(`/report/${event.slug}`);
    await choose(page, WRONG);
    expect(await overflow(page)).toBeLessThanOrEqual(0);
    await page.getByLabel('Summary').fill('Superlongwordwithoutanybreaks'.repeat(5));
    await page.getByRole('button', { name: 'Continue' }).click();
    await expect(page.getByRole('heading', { name: 'Check your correction' })).toBeVisible();
    expect(await overflow(page)).toBeLessThanOrEqual(0);
  });

  test("answers that failed the checks can't be sent by skipping the check page", async ({ page }) => {
    const event = await publishedEvent();
    const action = `/report/${event.slug}`;
    const confirm = async () =>
      page.request.post(action, {
        headers: { origin: new URL(page.url()).origin },
        form: { step: 'confirm', payload: await page.locator('input[name="payload"]').inputValue() },
      });
    // A bad email address on the first page.
    await page.goto(action);
    await choose(page, /spam/, '', 'nope');
    expect(await (await confirm()).text()).toContain('Enter an email address in the right format');
    // Nothing corrected and nothing described.
    await page.goto(action);
    await choose(page, WRONG);
    expect(await (await confirm()).text()).toContain('Tell us what is wrong');
    // A correction with a mistake in it.
    await page.getByLabel('Event name').fill('');
    await page.getByRole('button', { name: 'Continue' }).click();
    expect(await (await confirm()).text()).toContain('Enter the name of the event');
    expect(await reportsFor(event.id)).toEqual([]);
  });

  test('sending the same correction twice saves it once', async ({ page }) => {
    const event = await publishedEvent();
    await page.goto(`/report/${event.slug}`);
    await choose(page, WRONG);
    await page.getByLabel('Summary').fill('Conversas curtas.');
    await page.getByRole('button', { name: 'Continue' }).click();
    const payload = await page.locator('input[name="payload"]').inputValue();
    await page.getByRole('button', { name: 'Send correction' }).click();
    await expect(page.getByRole('heading', { name: 'Correction sent' })).toBeVisible();
    const again = await page.request.post(`/report/${event.slug}`, {
      headers: { origin: new URL(page.url()).origin },
      form: { step: 'confirm', payload },
    });
    expect(await again.text()).toContain('You have already sent this correction');
    expect(await reportsFor(event.id)).toHaveLength(1);
  });
});
