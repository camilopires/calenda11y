import { expect, expectNoAxeViolations, expectValidHtml, test } from '../a11y/fixtures.ts';
import { clearOutbox, fillEventForm, inDays, ownIp, sentEmails, service, uniq } from './support.ts';

test.describe('adding an event', () => {
  test.beforeEach(async ({ page }) => {
    await ownIp(page);
    clearOutbox();
  });

  test('works start to finish without JavaScript, including changing an answer', async ({ browser, baseURL }) => {
    const context = await browser.newContext({ javaScriptEnabled: false, baseURL: baseURL! });
    const page = await context.newPage();
    await ownIp(page);
    const title = `No JS meetup ${uniq()}`;
    // Its own address: acknowledgements are limited to 3 a day per address.
    const organiser = `organiser-${uniq()}@example.test`;
    await page.goto('/submit');
    await fillEventForm(page, { title: `${title} typo`, email: organiser });
    await page.getByRole('button', { name: 'Continue' }).click();

    await expect(page.getByRole('heading', { level: 1, name: 'Check your answers' })).toBeVisible();
    await expect(page.getByText(`${title} typo`)).toBeVisible();
    await page.getByRole('button', { name: 'Change event name' }).click();
    await expect(page).toHaveURL(/\/submit#f-title$/);
    await page.getByLabel('Event name').fill(title);
    await page.getByRole('button', { name: 'Continue' }).click();
    await page.getByRole('button', { name: 'Send for review' }).click();

    await expect(page).toHaveURL(/\/submit\/done$/);
    await expect(page.getByRole('heading', { name: 'Event sent for review' })).toBeVisible();
    await context.close();

    const { data } = await service()
      .from('events')
      .select('status, flags, starts_at, country_code')
      .eq('title', title)
      .single();
    expect(data).toMatchObject({
      status: 'pending',
      country_code: 'PT',
      starts_at: expect.stringMatching(/T17:30:00|T18:30:00/),
    });
    // Without JavaScript the spam check can't run, so the event is flagged for a closer look.
    expect(data!.flags).toContain('captcha_unverified');
    const email = sentEmails().find((m) => m.subject === `We've got your event: ${title}`);
    expect(email?.to).toBe(organiser);
  });

  test('sending the same answers twice creates one event', async ({ page }) => {
    const title = `Twice ${uniq()}`;
    await page.goto('/submit');
    await fillEventForm(page, { title });
    await page.getByRole('button', { name: 'Continue' }).click();
    const payload = await page.locator('input[name="payload"]').inputValue();
    await page.getByRole('button', { name: 'Send for review' }).click();
    await expect(page).toHaveURL(/\/submit\/done$/);
    const again = await page.request.post('/submit', {
      form: { step: 'confirm', payload },
      headers: { origin: new URL(page.url()).origin },
      maxRedirects: 0,
    });
    expect(again.status()).toBe(303);
    expect(again.headers().location).toBe('/submit/done?already=1');
    const { count } = await service().from('events').select('id', { count: 'exact', head: true }).eq('title', title);
    expect(count).toBe(1);
  });

  test('shows an error summary that takes focus and links to each field', async ({ page }) => {
    await page.goto('/submit');
    await page.getByLabel('Event website').fill('http://not-secure.example');
    await page.getByRole('button', { name: 'Continue' }).click();
    const summary = page.locator('.error-summary');
    await expect(summary).toBeFocused();
    // Focus announces it, so it isn't also an alert (that reads it twice).
    await expect(summary).not.toHaveAttribute('role');
    await expect(page).toHaveTitle(/^Error: Add an event \| calenda11y$/);
    expect(await summary.getByRole('link').count()).toBeGreaterThanOrEqual(9);
    await summary.getByRole('link', { name: 'Enter the website address in full, starting with https://' }).click();
    await expect(page.getByLabel('Event website')).toBeFocused();
    // What was typed is kept.
    await expect(page.getByLabel('Event website')).toHaveValue('http://not-secure.example');
    await expect(page.getByLabel('Event website')).toHaveAttribute('aria-invalid', 'true');
  });

  test('without JavaScript, errors are in the title, the summary and on each field', async ({ browser, baseURL }) => {
    const context = await browser.newContext({ javaScriptEnabled: false, baseURL: baseURL! });
    const page = await context.newPage();
    await ownIp(page);
    await page.goto('/submit');
    await expect(page).toHaveTitle('Add an event | calenda11y');
    await page.getByRole('button', { name: 'Continue' }).click();
    await expect(page).toHaveTitle(/^Error: Add an event/);
    await expect(page.locator('.error-summary')).toContainText('Enter the name of the event');
    await expect(page.locator('#f-title-error')).toContainText('Enter the name of the event');
    await context.close();
  });

  test('other forms put "Error:" in the title too', async ({ page }) => {
    await page.goto('/?from=nope');
    await expect(page).toHaveTitle(/^Error: /);
    await page.goto('/admin/login');
    await page.getByLabel('Email address').fill('not-an-email');
    await page.getByRole('button', { name: /link/i }).click();
    await expect(page).toHaveTitle(/^Error: Sign in to admin/);
    await page.goto('/sponsor?error=choice');
    await expect(page).toHaveTitle(/^Error: Sponsor calenda11y/);
    await page.goto('/');
    await expect(page).not.toHaveTitle(/^Error/);
  });

  test('a one-day event needs one date, with start and end times on one line', async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.goto('/submit');
    await page.getByRole('radio', { name: 'Yes, it has times' }).check();
    const top = async (label: string) => (await page.getByLabel(label, { exact: true }).boundingBox())!.y;
    expect(await top('Start time')).toBe(await top('End time'));
    expect(await top('Date')).toBeLessThan(await top('Start time'));
    // The end date is tucked away until it's needed.
    const more = page.locator('details', { has: page.getByText('It runs over more than one day') });
    await expect(more).not.toHaveAttribute('open');
    await expect(page.getByLabel('End date')).toBeHidden();
    await more.locator('summary').click();
    await expect(page.getByLabel('End date')).toBeVisible();
  });

  test('an end date that was entered, or has an error, keeps its section open', async ({ page }) => {
    await page.goto('/submit');
    await page.getByLabel('Date', { exact: true }).fill(inDays(20));
    await page.locator('summary', { hasText: 'It runs over more than one day' }).click();
    // Before the start date, so it has an error.
    await page.getByLabel('End date').fill(inDays(10));
    await page.getByRole('button', { name: 'Continue' }).click();
    await expect(page.getByLabel('End date')).toBeVisible();
    await page
      .locator('.error-summary')
      .getByRole('link', { name: 'The end date must be the same as or after the start date' })
      .first()
      .click();
    await expect(page.getByLabel('End date')).toBeFocused();
  });

  test('the type of event is required, explained, and shown on the check page', async ({ page }) => {
    await page.goto('/submit');
    const group = page.getByRole('group', { name: 'What kind of event is it?' });
    await expect(group).toBeVisible();
    await expect(group.locator('legend')).not.toContainText('optional');
    await fillEventForm(page, { title: `Typed ${uniq()}`, types: [] });
    await page.getByRole('button', { name: 'Continue' }).click();
    await page.locator('.error-summary').getByRole('link', { name: 'Choose at least one type of event' }).click();
    await expect(page.getByRole('checkbox', { name: 'Conference', exact: true })).toBeFocused();
    await page.getByRole('checkbox', { name: 'Conference', exact: true }).check();
    await page.getByRole('checkbox', { name: 'Workshop', exact: true }).check();
    await page.getByRole('button', { name: 'Continue' }).click();
    await expect(page.getByRole('heading', { level: 1, name: 'Check your answers' })).toBeVisible();
    const row = page.locator('.check-answers__row', { has: page.getByText('Type', { exact: true }) });
    await expect(row).toContainText('Conference');
    await expect(row).toContainText('Workshop');
  });

  test('a call for speakers is optional, checked, and shown on the check page', async ({ page }) => {
    await page.goto('/submit');
    await fillEventForm(page, { title: `Speakers wanted ${uniq()}`, startDate: inDays(20) });
    await page.getByLabel('Link to apply to speak').fill('https://example.org/speak');
    await page.getByLabel('Last day to apply').fill(inDays(-1));
    await page.getByRole('button', { name: 'Continue' }).click();
    await expect(page.locator('.error-summary')).toContainText('That call for speakers has already closed');
    await page.getByLabel('Last day to apply').fill(inDays(10));
    await page.getByRole('button', { name: 'Continue' }).click();
    const row = page.locator('.check-answers__row', { has: page.getByText('Call for speakers', { exact: true }) });
    await expect(row).toContainText('Apply by');
    await expect(row).toContainText('https://example.org/speak');
  });

  test('topics are optional, and shown on the check page', async ({ page }) => {
    await page.goto('/submit');
    const group = page.getByRole('group', { name: /^Topics/ });
    await expect(group.locator('legend')).toContainText('optional');
    await fillEventForm(page, { title: `Topical ${uniq()}` });
    await page.getByRole('checkbox', { name: 'Mobile apps', exact: true }).check();
    await page.getByRole('checkbox', { name: 'Testing and auditing', exact: true }).check();
    await page.getByRole('button', { name: 'Continue' }).click();
    const row = page.locator('.check-answers__row', { has: page.getByText('Topics', { exact: true }) });
    await expect(row).toContainText('Mobile apps');
    await expect(row).toContainText('Testing and auditing');
  });

  test('a tampered check page is refused', async ({ page }) => {
    await page.goto('/submit');
    const res = await page.request.post('/submit', {
      form: { step: 'confirm', payload: 'eyJmYWtlIjoxfQ.bad' },
      headers: { origin: new URL(page.url()).origin },
    });
    expect(await res.text()).toContain('Something went wrong with your answers');
  });

  test('the form, errors, check page and done page pass axe', async ({ page }) => {
    await page.goto('/submit');
    await expectNoAxeViolations(page, 'submit form');
    await expectValidHtml(page, '/submit');
    await page.getByRole('button', { name: 'Continue' }).click();
    await expectNoAxeViolations(page, 'submit errors');
    await fillEventForm(page, { title: `Axe ${uniq()}`, online: true });
    await page.getByRole('button', { name: 'Continue' }).click();
    await expect(page.getByRole('heading', { name: 'Check your answers' })).toBeFocused();
    await expectNoAxeViolations(page, 'check answers');
    await page.getByRole('button', { name: 'Send for review' }).click();
    await expectNoAxeViolations(page, 'done');
  });
});

test.describe('fields that only apply to some events', () => {
  const NO_SCRIPT_HINTS = ['Only needed if the event has times.', 'Only needed if people can attend in person.'];

  test.beforeEach(async ({ page }) => {
    await ownIp(page);
  });

  test('times show only for events with times, and keep what was typed', async ({ page }) => {
    await page.goto('/submit');
    const start = page.getByLabel('Start time');
    const end = page.getByLabel('End time');
    await expect(start).toBeHidden();
    await expect(end).toBeHidden();
    await page.getByRole('radio', { name: 'Yes, it has times' }).check();
    await expect(start).toBeVisible();
    await expect(end).toBeVisible();
    await expect(start).toHaveAttribute('required', '');
    await expect(end).toHaveAttribute('required', '');
    await start.fill('18:30');
    await page.getByRole('radio', { name: 'No, it runs all day' }).check();
    await expect(start).toBeHidden();
    await expect(end).toBeHidden();
    await expect(start).not.toHaveAttribute('required');
    await expect(end).not.toHaveAttribute('required');
    await page.getByRole('radio', { name: 'Yes, it has times' }).check();
    await expect(start).toHaveValue('18:30');
    await expect(start).toHaveAttribute('required', '');
  });

  test('the place shows only for events people can attend in person', async ({ page }) => {
    await page.goto('/submit');
    const country = page.getByLabel('Country');
    const city = page.getByLabel('Town or city');
    const venue = page.getByLabel(/^Venue and address/);
    const place = [country, city, venue];
    for (const f of place) await expect(f).toBeHidden();
    for (const name of ['In person', 'In person and online']) {
      await page.getByRole('radio', { name, exact: true }).check();
      for (const f of place) await expect(f).toBeVisible();
      await expect(country).toHaveAttribute('required', '');
      await expect(city).toHaveAttribute('required', '');
      await expect(venue).not.toHaveAttribute('required');
      await page.getByRole('radio', { name: 'Online', exact: true }).check();
      for (const f of place) await expect(f).toBeHidden();
      await expect(country).not.toHaveAttribute('required');
      await expect(city).not.toHaveAttribute('required');
    }
  });

  test('the hints for people without JavaScript are not shown', async ({ page }) => {
    await page.goto('/submit');
    for (const hint of NO_SCRIPT_HINTS) await expect(page.getByText(hint)).toHaveCount(0);
    for (const gone of ['Leave blank if it runs all day.', 'Not needed for online-only events.'])
      await expect(page.getByText(gone)).toHaveCount(0);
    await page.getByRole('radio', { name: 'Yes, it has times' }).check();
    await expect(page.getByLabel('Start time')).not.toHaveAttribute('aria-describedby');
  });

  test('Tab skips hidden fields and reaches revealed ones', async ({ page }) => {
    await page.goto('/submit');
    // Date and time inputs have their own stops inside, so go backwards from
    // the toggle after them.
    const more = page.locator('details.form-more summary');
    await page.getByRole('radio', { name: 'No, it runs all day' }).check();
    await more.focus();
    await page.keyboard.press('Shift+Tab');
    await expect(page.getByLabel('Date', { exact: true })).toBeFocused();
    await page.getByRole('radio', { name: 'Yes, it has times' }).check();
    await more.focus();
    await page.keyboard.press('Shift+Tab');
    await expect(page.getByLabel('End time')).toBeFocused();

    await page.getByRole('radio', { name: 'Online', exact: true }).focus();
    await page.keyboard.press('Space');
    await page.keyboard.press('Tab');
    await expect(page.getByRole('radio', { name: 'Yes, it is free' })).toBeFocused();
    await page.getByRole('radio', { name: 'In person', exact: true }).check();
    await page.getByRole('radio', { name: 'In person', exact: true }).focus();
    await page.keyboard.press('Tab');
    await expect(page.getByLabel('Country')).toBeFocused();
  });

  test('fields with errors stay visible, so every error link reaches its field', async ({ page }) => {
    await page.goto('/submit');
    await page.getByRole('radio', { name: 'Yes, it has times' }).check();
    await page.getByRole('radio', { name: 'In person', exact: true }).check();
    await expectNoAxeViolations(page, 'submit form with times and place');
    await page.getByRole('button', { name: 'Continue' }).click();
    await expect(page.locator('.error-summary')).toBeFocused();
    await expect(page.getByLabel('Start time')).toBeVisible();
    await expect(page.getByLabel('Country')).toBeVisible();
    await expectNoAxeViolations(page, 'submit errors with times and place');
    await expect(page.getByText('Only needed if the event has times.')).toHaveCount(0);
    // Changing the answer doesn't hide a field that has an error, but it
    // says the field is no longer needed, and stops being required.
    await page.getByRole('radio', { name: 'No, it runs all day' }).check();
    await page.getByRole('radio', { name: 'Online', exact: true }).check();
    await expect(page.getByText('Only needed if the event has times.')).toHaveCount(2);
    await expect(page.getByText('Only needed if people can attend in person.')).toHaveCount(2);
    await expect(page.getByLabel('Start time')).toHaveAccessibleDescription(/Only needed if the event has times\./);
    await expect(page.getByLabel('Start time')).not.toHaveAttribute('required');
    await expect(page.getByLabel('Country')).not.toHaveAttribute('required');
    await expectNoAxeViolations(page, 'submit errors after changing the answers');
    const links = page.locator('.error-summary a');
    const count = await links.count();
    expect(count).toBeGreaterThan(0);
    for (let i = 0; i < count; i++) {
      const href = (await links.nth(i).getAttribute('href'))!;
      await links.nth(i).click();
      const target = page.locator(href);
      await expect(target).toBeVisible();
      await expect(target).toBeFocused();
    }
  });

  test('without JavaScript every field shows, with hints saying when it is needed', async ({ browser, baseURL }) => {
    const context = await browser.newContext({ javaScriptEnabled: false, baseURL: baseURL! });
    const page = await context.newPage();
    await page.goto('/submit');
    for (const label of ['Start time', 'End time', 'Country', 'Town or city'])
      await expect(page.getByLabel(label)).toBeVisible();
    await expect(page.getByLabel(/^Venue and address/)).toBeVisible();
    for (const hint of NO_SCRIPT_HINTS) await expect(page.getByText(hint)).toHaveCount(2);
    await context.close();
  });
});

test.describe('reporting a problem', () => {
  test('can be done with the keyboard alone', async ({ page }) => {
    await ownIp(page);
    clearOutbox();
    await page.goto('/report/lisbon-inclusive-design-meetup');
    await expectNoAxeViolations(page, 'report form');
    // Tab to the first reason and choose "The event has been cancelled or moved".
    const first = page.getByRole('radio').first();
    await first.focus();
    await page.keyboard.press('ArrowDown');
    await expect(page.getByRole('radio', { name: /cancelled or moved/ })).toBeChecked();
    await page.keyboard.press('Tab');
    await expect(page.getByLabel(/Details/)).toBeFocused();
    await page.keyboard.type('It moved to next week.');
    await page.keyboard.press('Tab');
    await page.keyboard.press('Tab');
    await expect(page.getByRole('button', { name: 'Continue' })).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(page.getByRole('heading', { name: 'Check your report' })).toBeFocused();
    await expectNoAxeViolations(page, 'report check');
    await page.getByRole('button', { name: 'Send report' }).focus();
    await page.keyboard.press('Enter');
    await expect(page.getByRole('heading', { name: 'Report sent' })).toBeVisible();
    const { data } = await service()
      .from('event_reports')
      .select('reason, details')
      .eq('details', 'It moved to next week.')
      .limit(1)
      .single();
    expect(data!.reason).toBe('cancelled');
  });
});
