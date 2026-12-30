import { expect, expectNoAxeViolations, test } from '../a11y/fixtures.ts';
import {
  frontOfQueue,
  insertPendingEvent,
  clearOutbox,
  ensureAdmin,
  ensureUser,
  fillEventForm,
  inDays,
  ownIp,
  sentEmails,
  service,
  signIn,
  smallTargets,
  uniq,
} from './support.ts';
import type { Page } from '@playwright/test';

async function submitEvent(page: Page, title: string): Promise<string> {
  await page.goto('/submit');
  await fillEventForm(page, { title, email: 'submitter@example.test' });
  await page.getByRole('button', { name: 'Continue' }).click();
  await page.getByRole('button', { name: 'Send for review' }).click();
  await expect(page).toHaveURL(/\/submit\/done$/);
  const { data } = await service().from('events').select('id').eq('title', title).single();
  await frontOfQueue(data!.id);
  return data!.id as string;
}

/** The number beside a link in the admin menu; 0 when there isn't one. */
async function navCount(page: Page, label: string): Promise<number> {
  const link = page.getByRole('navigation', { name: 'Admin' }).getByRole('link', { name: label });
  // A failed count also leaves the number out.
  await expect(page.getByText('a number is missing from the admin menu')).toHaveCount(0);
  return Number(/\((\d+)\)/.exec(await link.innerText())?.[1] ?? 0);
}

test.describe('admin', () => {
  test.beforeEach(async ({ page }) => {
    await ownIp(page);
    clearOutbox();
  });

  test('sends signed-out visitors to the sign-in page', async ({ page }) => {
    await page.goto('/admin');
    await expect(page).toHaveURL(/\/admin\/login\?next=%2Fadmin$/);
    await expectNoAxeViolations(page, 'admin login');
    const res = await page.request.get('/admin');
    expect(res.headers()['cache-control']).toBe('private, no-store');
  });

  test('asking for a sign-in link gives the same answer for any address', async ({ page }) => {
    await page.goto('/admin/login');
    await page.getByLabel('Email address').fill('nobody-at-all@example.test');
    await page.getByRole('button', { name: 'Email me a sign-in link' }).click();
    await expect(page.getByText(/If nobody-at-all@example.test belongs to an admin/)).toBeVisible();
  });

  test('signed-in people who are not admins are turned away', async ({ page }) => {
    const email = `notadmin-${uniq()}@example.test`;
    await ensureUser(email);
    await signIn(page, email);
    const res = await page.request.get('/admin');
    expect(res.status()).toBe(403);
  });

  test('a bad sign-in link never redirects off the site', async ({ page }) => {
    const res = await page.request.get('/admin/auth/callback?token_hash=nope&type=magiclink&next=//evil.example', {
      maxRedirects: 0,
    });
    expect(res.headers().location).toBe('/admin/login?error=link&next=%2Fadmin');
  });

  test('approving an event publishes it and emails the person who added it', async ({ page }) => {
    const title = `Approve me ${uniq()}`;
    const id = await submitEvent(page, title);
    await signIn(page, await ensureAdmin());
    await expect(page.getByRole('heading', { level: 1, name: 'Events' })).toBeVisible();
    await expectNoAxeViolations(page, 'admin queue');
    await page.getByRole('link', { name: title }).click();
    await expect(page).toHaveURL(new RegExp(`/admin/events/${id}$`));
    await expectNoAxeViolations(page, 'admin event');
    const waiting = await navCount(page, 'Review queue');
    expect(waiting).toBeGreaterThan(0);
    await page.getByRole('button', { name: 'Publish' }).click();
    await expect(page.getByText('Event published.')).toBeVisible();
    expect(await navCount(page, 'Review queue')).toBe(waiting - 1);

    const { data } = await service().from('events').select('slug, status').eq('id', id).single();
    expect(data!.status).toBe('approved');
    await page.goto(`/events/${data!.slug}`);
    await expect(page.getByRole('heading', { level: 1, name: title })).toBeVisible();
    expect(
      sentEmails().some((m) => m.to === 'submitter@example.test' && m.subject === `Your event is published: ${title}`),
    ).toBe(true);
  });

  test('an edit to a published event can be emailed to the person who added it', async ({ page }) => {
    const title = `Edit and tell ${uniq()}`;
    const id = await submitEvent(page, title);
    await signIn(page, await ensureAdmin(), `/admin/events/${id}`);
    // Not before it's published: nothing of theirs has gone live yet.
    await expect(page.getByRole('checkbox', { name: 'Email them about these changes' })).toHaveCount(0);
    await page.getByRole('button', { name: 'Publish' }).click();
    await expect(page.getByText('Event published.')).toBeVisible();

    await page.goto(`/admin/events/${id}`);
    const box = page.getByRole('checkbox', { name: 'Email them about these changes' });
    await expect(box).not.toBeChecked();
    await expectNoAxeViolations(page, 'admin event with notify checkbox');
    await page.getByLabel('Start time').fill('11:00');
    await box.check();
    await page.getByRole('button', { name: 'Save changes' }).click();
    await expect(page.getByText('Saved. We emailed the person who added it about the changes.')).toBeVisible();
    await expect
      .poll(() => sentEmails().find((m) => m.subject === `We updated your event: ${title}`))
      .toMatchObject({ to: 'submitter@example.test', text: expect.stringContaining('We changed: When.') });
  });

  test('an imported event has no one to email about an edit', async ({ page }) => {
    const id = await insertPendingEvent(`Imported ${uniq()}`, { types: ['talk'], flags: [] });
    await service().from('events').update({ status: 'approved', approved_at: new Date().toISOString() }).eq('id', id);
    await signIn(page, await ensureAdmin(), `/admin/events/${id}`);
    await expect(page.getByRole('heading', { name: 'Edit details' })).toBeVisible();
    await expect(page.getByRole('checkbox', { name: 'Email them about these changes' })).toHaveCount(0);
  });

  test('the edit form shows times and place only when the event has them', async ({ page }) => {
    const allDay = await insertPendingEvent(`All day online ${uniq()}`, {
      all_day: true,
      starts_at: null,
      ends_at: null,
      start_date: inDays(30),
      end_date: inDays(31),
    });
    const timed = await insertPendingEvent(`Timed in person ${uniq()}`, {
      format: 'in_person',
      country_code: 'PT',
      city: 'Porto',
    });
    await signIn(page, await ensureAdmin(), `/admin/events/${allDay}`);
    await expect(page.getByRole('radio', { name: 'No, it runs all day' })).toBeChecked();
    await expect(page.getByLabel('Start time')).toBeHidden();
    await expect(page.getByLabel('Country')).toBeHidden();
    await page.goto(`/admin/events/${timed}`);
    await expect(page.getByLabel('Start time')).toBeVisible();
    await expect(page.getByLabel('Country')).toBeVisible();
    await expect(page.getByLabel('Town or city')).toHaveValue('Porto');
  });

  test('rejecting needs a reason and a confirmation, and emails the reason', async ({ page }) => {
    const title = `Reject me ${uniq()}`;
    const id = await submitEvent(page, title);
    await signIn(page, await ensureAdmin(), `/admin/events/${id}`);
    await page.getByRole('button', { name: 'Reject' }).click();
    await expect(page.getByRole('heading', { name: 'Reject this event?' })).toBeFocused();
    await page.getByRole('button', { name: 'Reject event' }).click();
    await expect(page.locator('.error-summary')).toContainText('Enter why the event is not being published');
    await expectNoAxeViolations(page, 'reject with error');
    await page.getByLabel('Reason').fill('It is not about accessibility.');
    await page.getByRole('button', { name: 'Reject event' }).click();
    await expect(page.getByText('Event rejected.')).toBeVisible();
    const mail = sentEmails().find((m) => m.subject === `Your event was not published: ${title}`);
    expect(mail?.text).toContain('It is not about accessibility.');
  });

  test('two admins editing at once cannot overwrite each other', async ({ page, browser, baseURL }) => {
    const id = await submitEvent(page, `Conflict ${uniq()}`);
    const admin = await ensureAdmin();
    await signIn(page, admin, `/admin/events/${id}`);
    const other = await (await browser.newContext({ baseURL: baseURL! })).newPage();
    await signIn(other, admin, `/admin/events/${id}`);

    await page.getByLabel('Event name').fill('First admin title');
    await page.getByRole('button', { name: 'Save changes' }).click();
    await expect(page.getByText('Saved.')).toBeVisible();

    await other.getByLabel('Event name').fill('Second admin title');
    await other.getByRole('button', { name: 'Save changes' }).click();
    await expect(other.locator('.error-summary')).toContainText('Someone else changed this event');
    // Their typing is kept so they can decide what to do.
    await expect(other.getByLabel('Event name')).toHaveValue('Second admin title');
    const { data } = await service().from('events').select('title').eq('id', id).single();
    expect(data!.title).toBe('First admin title');
  });

  test('if the session expires while saving, the changes come back after signing in (2.2.5)', async ({ page }) => {
    const id = await submitEvent(page, `Draft ${uniq()}`);
    const admin = await ensureAdmin();
    await signIn(page, admin, `/admin/events/${id}`);
    await page.getByLabel('Event name').fill('Kept through sign-in');
    // The session ends (for example it timed out somewhere else).
    const cookies = await page.context().cookies();
    await page.context().clearCookies();
    await page.context().addCookies(cookies.filter((c) => !c.name.startsWith('sb-')));
    await page.getByRole('button', { name: 'Save changes' }).click();
    await expect(page).toHaveURL(/\/admin\/login\?next=.*&expired=1$/);
    await expect(page.getByText("Sign in again and we'll bring back what you were working on.")).toBeVisible();

    await signIn(page, admin, `/admin/events/${id}`);
    await expect(page.getByText('You were signed out while saving, so we kept your changes.')).toBeVisible();
    await expect(page.getByLabel('Event name')).toHaveValue('Kept through sign-in');
  });

  test('bulk publishing shows a check page first', async ({ page }) => {
    const a = `Bulk A ${uniq()}`;
    const b = `Bulk B ${uniq()}`;
    await submitEvent(page, a);
    await submitEvent(page, b);
    await signIn(page, await ensureAdmin());
    await page.getByRole('checkbox', { name: a }).check();
    await page.getByRole('checkbox', { name: b }).check();
    await page.getByRole('button', { name: 'Publish selected events' }).click();
    await expect(page.getByRole('heading', { name: 'Publish 2 events?' })).toBeFocused();
    await expectNoAxeViolations(page, 'bulk check');
    await page.getByRole('button', { name: 'Publish these events' }).click();
    await expect(page.getByText('Events published. 2 published.')).toBeVisible();
  });

  test('"Select all" ticks and clears every event on the page', async ({ page }) => {
    await submitEvent(page, `Select all A ${uniq()}`);
    await submitEvent(page, `Select all B ${uniq()}`);
    await signIn(page, await ensureAdmin());
    const rows = page.locator('form input[name="event"]');
    const n = await rows.count();
    expect(n).toBeGreaterThan(1);
    const all = page.getByRole('checkbox', { name: 'Select all events on this page' });
    await expect(all).toBeVisible();
    // It isn't sent with the form.
    await expect(all).not.toHaveAttribute('name');
    await all.focus();
    await page.keyboard.press('Space');
    for (let i = 0; i < n; i++) await expect(rows.nth(i)).toBeChecked();
    await rows.first().uncheck();
    await expect(all).toBeChecked({ indeterminate: true });
    await expect(all).toHaveJSProperty('indeterminate', true);
    await all.focus();
    await page.keyboard.press('Space');
    for (let i = 0; i < n; i++) await expect(rows.nth(i)).toBeChecked();
    await expect(all).toBeChecked();
    await page.keyboard.press('Space');
    for (let i = 0; i < n; i++) await expect(rows.nth(i)).not.toBeChecked();
    // Ticking every row by hand ticks "Select all" too.
    for (let i = 0; i < n; i++) await rows.nth(i).check();
    await expect(all).toBeChecked();
    await expectNoAxeViolations(page, 'admin queue with select all');
    await page.getByRole('button', { name: 'Publish selected events' }).click();
    await expect(page.getByRole('heading', { level: 1, name: /^Publish \d+ events?\?$/ })).toBeFocused();
  });

  test('without JavaScript there is no "Select all"', async ({ page }) => {
    await submitEvent(page, `No JS select ${uniq()}`);
    await signIn(page, await ensureAdmin());
    const html = await (await page.request.get('/admin')).text();
    expect(html).toMatch(/<span[^>]*data-select-all[^>]*hidden|<span[^>]*hidden[^>]*data-select-all/);
  });

  test('unpublishing puts an event back in the review list', async ({ page }) => {
    const title = `Unpublish ${uniq()}`;
    const id = await submitEvent(page, title);
    await signIn(page, await ensureAdmin(), `/admin/events/${id}`);
    await page.getByRole('button', { name: 'Publish' }).click();
    await page.goto(`/admin/events/${id}`);
    await page.getByRole('button', { name: 'Take off the site' }).click();
    await expect(page.getByText('Event taken off the site.')).toBeVisible();
    const { data } = await service().from('events').select('status').eq('id', id).single();
    expect(data!.status).toBe('pending');
  });

  test('the menu says how many reports are open, and no number when none are', async ({ page }) => {
    const db = service();
    const event_id = await insertPendingEvent(`Reported ${uniq()}`);
    // Other tests leave open reports behind: close them for now, so this one is the only one.
    // A closed correction must have an outcome; any other report can't have one.
    const { data: others, error: listing } = await db
      .from('event_reports')
      .select('id, correction')
      .is('resolved_at', null);
    if (listing) throw listing;
    const setOthers = async (resolved_at: string | null) => {
      for (const { id, correction } of others) {
        const outcome = resolved_at && correction !== null ? 'declined' : null;
        const { error } = await db.from('event_reports').update({ resolved_at, outcome }).eq('id', id);
        if (error) throw error;
      }
    };
    try {
      await setOthers(new Date().toISOString());
      const { error } = await db.from('event_reports').insert({ event_id, reason: 'wrong_details' });
      if (error) throw error;
      await signIn(page, await ensureAdmin(), '/admin/reports');
      const link = page.getByRole('navigation', { name: 'Admin' }).getByRole('link', { name: 'Reports' });
      await expect(link).toHaveAccessibleName('Reports (1) waiting');
      await expectNoAxeViolations(page, 'admin menu with numbers');
      await page.getByRole('button', { name: 'Mark as dealt with' }).click();
      await expect(page.getByText('Report marked as dealt with.')).toBeVisible();
      await expect(link).toHaveAccessibleName('Reports');
    } finally {
      await setOthers(null);
    }
  });

  test('admin pages pass axe', async ({ page }) => {
    await signIn(page, await ensureAdmin());
    for (const path of [
      '/admin?view=approved',
      '/admin/reports',
      '/admin/reports?show=resolved',
      '/admin/email-outbox',
      '/admin/subscribers',
    ]) {
      await page.goto(path);
      await expectNoAxeViolations(page, path);
    }
  });

  test('a rejection reason typed before the session expired comes back too', async ({ page }) => {
    const id = await submitEvent(page, `Draft reject ${uniq()}`);
    const admin = await ensureAdmin();
    await signIn(page, admin, `/admin/events/${id}`);
    await page.getByRole('button', { name: 'Reject' }).click();
    await page.getByLabel('Reason').fill('Kept reason');
    const cookies = await page.context().cookies();
    await page.context().clearCookies();
    await page.context().addCookies(cookies.filter((c) => !c.name.startsWith('sb-')));
    await page.getByRole('button', { name: 'Reject event' }).click();
    await expect(page).toHaveURL(/\/admin\/login\?next=.*&expired=1$/);
    await signIn(page, admin, `/admin/events/${id}`);
    await expect(page.getByText('so we kept your reason')).toBeVisible();
    await expect(page.getByLabel('Reason')).toHaveValue('Kept reason');
    // Nothing happened yet: it's still waiting for review.
    const { data } = await service().from('events').select('status').eq('id', id).single();
    expect(data!.status).toBe('pending');
  });

  test('oversized drafts are not kept', async ({ page }) => {
    const res = await page.request.post('/admin/events/00000000-0000-4000-8000-000000000000', {
      headers: { origin: 'http://127.0.0.1:4322' },
      form: { step: 'save', title: 'x'.repeat(200_000) },
      maxRedirects: 0,
    });
    expect(res.status()).toBe(303);
    expect((await page.context().cookies()).some((c) => c.name === 'admin_draft')).toBe(false);
  });
  test('rejecting without a reason moves focus to the error summary, not the heading', async ({ page }) => {
    const id = await submitEvent(page, `No reason ${uniq()}`);
    await signIn(page, await ensureAdmin(), `/admin/events/${id}`);
    await page.getByRole('button', { name: 'Reject' }).click();
    await page.getByRole('button', { name: 'Reject event' }).click();
    await expect(page.locator('.error-summary')).toBeFocused();
    await expect(page).toHaveTitle(/^Error: /);
    // The event's time explains its time zone abbreviation here too.
    await page.goto(`/admin/events/${id}`);
    await expect(page.locator('.lede abbr').first()).toHaveAttribute('title', /Mean Time|Universal Time/);
  });
  test('an event with no type cannot be published until one is added', async ({ page }) => {
    const title = `Untyped ${uniq()}`;
    const id = await insertPendingEvent(title);
    await signIn(page, await ensureAdmin());
    await expect(page.locator('tr', { hasText: title })).toContainText('Needs a type');
    await page.goto(`/admin/events/${id}`);
    await page.getByRole('button', { name: 'Publish', exact: true }).click();
    await expect(page.locator('.error-summary')).toBeFocused();
    await expect(page.locator('.error-summary')).toContainText('Add at least one type before publishing');
    let { data } = await service().from('events').select('status, flags').eq('id', id).single();
    expect(data!.status).toBe('pending');

    await page.getByRole('checkbox', { name: 'Workshop', exact: true }).check();
    await page.getByRole('button', { name: 'Save changes' }).click();
    await expect(page.getByText('Saved.')).toBeVisible();
    await page.getByRole('button', { name: 'Publish', exact: true }).click();
    await expect(page.getByText('Event published.')).toBeVisible();
    ({ data } = await service().from('events').select('status, flags, types').eq('id', id).single());
    expect(data).toEqual({ status: 'approved', flags: [], types: ['workshop'] });
  });

  test('chosen types survive a session expiring and a version conflict', async ({ page, browser, baseURL }) => {
    const id = await submitEvent(page, `Types kept ${uniq()}`);
    const admin = await ensureAdmin();
    await signIn(page, admin, `/admin/events/${id}`);
    await page.getByRole('checkbox', { name: 'Conference', exact: true }).check();
    await page.getByRole('checkbox', { name: 'Training course', exact: true }).check();
    const cookies = await page.context().cookies();
    await page.context().clearCookies();
    await page.context().addCookies(cookies.filter((c) => !c.name.startsWith('sb-')));
    await page.getByRole('button', { name: 'Save changes' }).click();
    await signIn(page, admin, `/admin/events/${id}`);
    await expect(page.getByRole('checkbox', { name: 'Conference', exact: true })).toBeChecked();
    await expect(page.getByRole('checkbox', { name: 'Training course', exact: true })).toBeChecked();

    // Someone else saves first; our ticked types are kept on the form.
    const other = await (await browser.newContext({ baseURL: baseURL! })).newPage();
    await signIn(other, admin, `/admin/events/${id}`);
    await other.getByLabel('Event name').fill('Saved by the other admin');
    await other.getByRole('button', { name: 'Save changes' }).click();
    await expect(other.getByText('Saved.')).toBeVisible();
    await page.getByRole('button', { name: 'Save changes' }).click();
    await expect(page.locator('.error-summary')).toContainText('Someone else changed this event');
    await expect(page.getByRole('checkbox', { name: 'Conference', exact: true })).toBeChecked();
    await expect(page.getByRole('checkbox', { name: 'Training course', exact: true })).toBeChecked();
  });

  test('bulk publishing skips events that have no type yet', async ({ page }) => {
    const typed = `Bulk typed ${uniq()}`;
    const untyped = `Bulk untyped ${uniq()}`;
    await submitEvent(page, typed);
    const untypedId = await insertPendingEvent(untyped);
    await signIn(page, await ensureAdmin());
    await page.getByRole('checkbox', { name: typed }).check();
    await page.getByRole('checkbox', { name: untyped }).check();
    await page.getByRole('button', { name: 'Publish selected events' }).click();
    await expect(page.getByRole('heading', { name: 'Publish 1 event?' })).toBeVisible();
    await expect(page.getByRole('heading', { name: "Can't publish yet: no type" })).toBeVisible();
    await expect(page.locator('.notice--important')).toContainText(untyped);
    await expectNoAxeViolations(page, 'bulk check with untyped');
    await page.getByRole('button', { name: 'Publish these events' }).click();
    // The check page already listed the untyped one, so only the typed one was sent.
    await expect(page.getByText('Events published. 1 published.')).toBeVisible();
    const { data } = await service().from('events').select('status').eq('id', untypedId).single();
    expect(data!.status).toBe('pending');
  });
  test('a publish request sent without the check page still skips events with no type', async ({ page }) => {
    const id = await insertPendingEvent(`Direct ${uniq()}`);
    await signIn(page, await ensureAdmin());
    const { data: ev } = await service().from('events').select('version').eq('id', id).single();
    const res = await page.request.post('/admin/bulk', {
      headers: { origin: new URL(page.url()).origin },
      form: { step: 'confirm', event: `${id}:${ev!.version}` },
      maxRedirects: 0,
    });
    expect(res.status()).toBe(200);
    expect(await res.text()).toContain('None of these can be published yet');
    const { data } = await service().from('events').select('status').eq('id', id).single();
    expect(data!.status).toBe('pending');
  });
  test('the subscribers page counts alert subscribers and lists alert rounds', async ({ page }) => {
    await service()
      .from('alert_rounds')
      .insert({
        cadence: 'daily',
        round_date: '2033-02-03',
        snapshot_seq: 0,
        status: 'complete',
        counts: { queued: 4 },
      });
    await signIn(page, await ensureAdmin(), '/admin/subscribers');
    await expect(page.getByText('Daily alerts')).toBeVisible();
    await expect(page.getByText('Alerts as they happen')).toBeVisible();
    await expect(page.getByText(/Daily, 2033-02-03: finished\. 4 emails queued/)).toBeVisible();
    await service().from('alert_rounds').delete().eq('round_date', '2033-02-03');
  });
  test("admins see an event's map position, and can ask for it to be looked up again", async ({ page }) => {
    const id = await insertPendingEvent(`Lost ${uniq()}`, {
      format: 'in_person',
      country_code: 'GB',
      city: 'Atlantis',
      types: ['meetup'],
      flags: [],
    });
    await service().from('events').update({ geo_status: 'not_found' }).eq('id', id);
    await signIn(page, await ensureAdmin());
    await expect(page.locator('tr', { hasText: 'Lost' }).first()).toContainText('No map position');
    await page.goto(`/admin/events/${id}`);
    await expect(page.getByText("Not found, so it won't show in near-me searches")).toBeVisible();
    await page.getByRole('button', { name: 'Look it up again' }).click();
    await expect(page.getByText('Saved.')).toBeVisible();
    await expect(page.getByText('Waiting to be looked up')).toBeVisible();
    const { data } = await service().from('events').select('geo_status').eq('id', id).single();
    expect(data!.geo_status).toBe('pending');
  });
});

test.describe('wide admin tables can be scrolled with the keyboard (2.1.1)', () => {
  async function tabToAndScroll(page: Page, name: string) {
    const region = page.getByRole('region', { name });
    await expect(region).toBeVisible();
    expect(await region.evaluate((el) => el.scrollWidth > el.clientWidth), `${name} overflows`).toBe(true);
    await page.locator('body').focus();
    let reached = false;
    for (let i = 0; i < 120 && !reached; i++) {
      await page.keyboard.press('Tab');
      reached = await region.evaluate((el) => el === document.activeElement);
    }
    expect(reached, `Tab reaches ${name}`).toBe(true);
    await page.keyboard.press('ArrowRight');
    await expect.poll(() => region.evaluate((el) => el.scrollLeft)).toBeGreaterThan(0);
  }

  test('the scheduled jobs table', async ({ page }) => {
    const key = `import:e2e-${uniq()}`;
    await service()
      .from('jobs')
      .insert({ key, kind: 'import', interval_seconds: 3600, last_error: 'The feed answered with HTTP 503 again' });
    try {
      await page.setViewportSize({ width: 320, height: 900 });
      await signIn(page, await ensureAdmin(), '/admin/jobs');
      await tabToAndScroll(page, 'Scheduled jobs');
      await expectNoAxeViolations(page, '/admin/jobs at 320px');
    } finally {
      await service().from('jobs').delete().eq('key', key);
    }
  });

  test('the changes from the source table', async ({ page }) => {
    const id = await insertPendingEvent(`Changed ${uniq()}`, {
      pending_changes: { title: 'A much longer title that the source now gives this event', city: 'Porto' },
    });
    await page.setViewportSize({ width: 320, height: 900 });
    await signIn(page, await ensureAdmin(), `/admin/events/${id}`);
    await tabToAndScroll(page, 'Changes from the source');
  });
});

test.describe('bulk reject', () => {
  test.beforeEach(async ({ page }) => {
    await ownIp(page);
  });

  const status = async (id: string) =>
    (await service().from('events').select('status').eq('id', id).single()).data!.status as string;
  const version = async (id: string) =>
    (await service().from('events').select('version').eq('id', id).single()).data!.version as number;
  const origin = (page: Page) => ({ origin: new URL(page.url()).origin });
  const rejectMail = (title: string) =>
    sentEmails().find((m) => m.subject === `Your event was not published: ${title}`);

  async function chooseAndReject(page: Page, titles: string[]) {
    for (const t of titles) await page.getByRole('checkbox', { name: t }).check();
    await page.getByRole('button', { name: 'Reject selected events' }).click();
  }

  test('rejecting form events needs one reason, which is emailed to each person', async ({ page }) => {
    const a = `Bulk reject A ${uniq()}`;
    const b = `Bulk reject B ${uniq()}`;
    const ids = [await submitEvent(page, a), await submitEvent(page, b)];
    await signIn(page, await ensureAdmin());
    await chooseAndReject(page, [a, b]);
    await expect(page.getByRole('heading', { level: 1, name: 'Reject 2 events?' })).toBeFocused();
    await expect(page.locator('main li', { hasText: a })).toContainText("(we'll email the person who added it)");
    await expect(page.getByLabel('Reason')).toBeVisible();
    await expectNoAxeViolations(page, 'bulk reject check');
    expect(await smallTargets(page)).toEqual([]);

    await page.getByRole('button', { name: 'Reject these events' }).click();
    await expect(page.locator('.error-summary')).toBeFocused();
    await expect(page.locator('.error-summary')).toContainText('Enter why these events are not being published');
    await expect(page).toHaveTitle(/^Error: /);
    await expectNoAxeViolations(page, 'bulk reject with error');
    expect(await smallTargets(page)).toEqual([]);
    for (const id of ids) expect(await status(id)).toBe('pending');
    expect(rejectMail(a)).toBeUndefined();

    await page.getByLabel('Reason').fill('These are not about accessibility.');
    await page.getByRole('button', { name: 'Reject these events' }).click();
    await expect(page.getByText('Events rejected. 2 rejected.')).toBeVisible();
    for (const id of ids) expect(await status(id)).toBe('rejected');
    expect(rejectMail(a)?.text).toContain('These are not about accessibility.');
    expect(rejectMail(b)?.text).toContain('These are not about accessibility.');
  });

  test('imported events, even with no type, are rejected without a reason', async ({ page }) => {
    const a = `Import reject A ${uniq()}`;
    const b = `Import reject B ${uniq()}`;
    const ids = [await insertPendingEvent(a), await insertPendingEvent(b)];
    await signIn(page, await ensureAdmin());
    await chooseAndReject(page, [a, b]);
    await expect(page.getByRole('heading', { level: 1, name: 'Reject 2 events?' })).toBeFocused();
    await expect(page.getByLabel('Reason')).toHaveCount(0);
    await expect(page.locator('main')).not.toContainText("we'll email");
    await page.getByRole('button', { name: 'Reject these events' }).click();
    await expect(page.getByText('Events rejected. 2 rejected.')).toBeVisible();
    for (const id of ids) expect(await status(id)).toBe('rejected');
  });

  test('a mix of imported and form events needs a reason, and nothing changes without one', async ({ page }) => {
    const imported = `Mixed import ${uniq()}`;
    const fromForm = `Mixed form ${uniq()}`;
    const ids = [await insertPendingEvent(imported), await submitEvent(page, fromForm)];
    await signIn(page, await ensureAdmin());
    await chooseAndReject(page, [imported, fromForm]);
    await expect(page.getByLabel('Reason')).toBeVisible();
    await page.getByRole('button', { name: 'Reject these events' }).click();
    await expect(page.locator('.error-summary')).toBeFocused();
    for (const id of ids) expect(await status(id)).toBe('pending');
  });

  test('requests sent straight to the page are checked too', async ({ page }) => {
    const title = `Direct reject ${uniq()}`;
    const id = await submitEvent(page, title);
    await signIn(page, await ensureAdmin());
    const event = async () => `${id}:${await version(id)}`;
    const post = async (form: Record<string, string>, headers = origin(page)) =>
      page.request.post('/admin/bulk', { headers, form: { event: await event(), ...form }, maxRedirects: 0 });

    // An unknown action does nothing at all.
    let res = await post({ action: 'rejet', step: 'confirm', reason: 'x' });
    expect(res.status()).toBe(200);
    expect(await res.text()).toContain('No events chosen');
    expect(await status(id)).toBe('pending');

    // A blank or too-long reason is refused, and kept.
    res = await post({ action: 'reject', step: 'confirm', reason: '   ' });
    expect(await res.text()).toContain('Enter why these events are not being published');
    const long = 'y'.repeat(2001);
    res = await post({ action: 'reject', step: 'confirm', reason: long });
    const html = await res.text();
    expect(html).toContain('Keep the reason to 2000 characters or fewer');
    expect(html).toContain(long);
    expect(await status(id)).toBe('pending');

    // From another site, nothing happens.
    res = await post({ action: 'reject', step: 'confirm', reason: 'ok' }, { origin: 'https://evil.example' });
    expect(res.status()).toBe(403);
    expect(await status(id)).toBe('pending');
    expect(rejectMail(title)).toBeUndefined();
  });

  test('a publish request with no action still publishes', async ({ page }) => {
    const title = `No action publish ${uniq()}`;
    const id = await submitEvent(page, title);
    await signIn(page, await ensureAdmin());
    const res = await page.request.post('/admin/bulk', {
      headers: origin(page),
      form: { step: 'confirm', event: `${id}:${await version(id)}` },
      maxRedirects: 0,
    });
    expect(res.status()).toBe(303);
    expect(await status(id)).toBe('approved');
  });

  test('events changed or reviewed by someone else meanwhile are listed, not lost', async ({ page }) => {
    const kept = `Kept ${uniq()}`;
    const edited = `Edited ${uniq()}`;
    const published = `Published elsewhere ${uniq()}`;
    const ids = [await insertPendingEvent(kept), await insertPendingEvent(edited), await insertPendingEvent(published)];
    await signIn(page, await ensureAdmin());
    await chooseAndReject(page, [kept, edited, published]);
    await expect(page.getByRole('heading', { level: 1, name: 'Reject 3 events?' })).toBeVisible();
    await service().from('events').update({ summary: 'Changed meanwhile.' }).eq('id', ids[1]!);
    await service()
      .from('events')
      .update({ status: 'approved', types: ['meetup'] })
      .eq('id', ids[2]!);
    await page.getByRole('button', { name: 'Reject these events' }).click();
    await expect(page.getByRole('heading', { level: 1, name: "Some events weren't rejected" })).toBeFocused();
    await expect(page.locator('main')).toContainText('1 event was rejected.');
    await expect(page.locator('main')).toContainText(edited);
    await expect(page.locator('main')).toContainText(published);
    expect(await status(ids[0]!)).toBe('rejected');
    expect(await status(ids[1]!)).toBe('pending');
    expect(await status(ids[2]!)).toBe('approved');
  });

  test('if the session expires while rejecting, the choices and reason come back (2.2.5)', async ({ page }) => {
    const title = `Bulk draft ${uniq()}`;
    const second = `Bulk draft two ${uniq()}`;
    const id = await submitEvent(page, title);
    await insertPendingEvent(second);
    const admin = await ensureAdmin();
    await signIn(page, admin);
    await chooseAndReject(page, [title, second]);
    await page.getByLabel('Reason').fill('Kept bulk reason');
    const cookies = await page.context().cookies();
    await page.context().clearCookies();
    await page.context().addCookies(cookies.filter((c) => !c.name.startsWith('sb-')));
    await page.getByRole('button', { name: 'Reject these events' }).click();
    await expect(page).toHaveURL(/\/admin\/login\?next=.*&expired=1$/);
    await signIn(page, admin, '/admin/bulk');
    await expect(page.getByText('You were signed out, so we kept your choices.')).toBeVisible();
    await expect(page.getByRole('heading', { level: 1, name: 'Reject 2 events?' })).toBeVisible();
    await expect(page.locator('main li', { hasText: second })).toBeVisible();
    await expect(page.getByLabel('Reason')).toHaveValue('Kept bulk reason');
    expect(await status(id)).toBe('pending');
  });

  test("visiting the bulk page doesn't throw away another page's kept changes", async ({ page }) => {
    const id = await submitEvent(page, `Other draft ${uniq()}`);
    const admin = await ensureAdmin();
    await signIn(page, admin, `/admin/events/${id}`);
    await page.getByLabel('Event name').fill('Still kept');
    const cookies = await page.context().cookies();
    await page.context().clearCookies();
    await page.context().addCookies(cookies.filter((c) => !c.name.startsWith('sb-')));
    await page.getByRole('button', { name: 'Save changes' }).click();
    await expect(page).toHaveURL(/expired=1$/);
    await signIn(page, admin, '/admin/bulk');
    await page.goto(`/admin/events/${id}`);
    await expect(page.getByLabel('Event name')).toHaveValue('Still kept');
  });

  test('works without JavaScript, reason and all', async ({ page: withJs, browser, baseURL }) => {
    const title = `No JS reject ${uniq()}`;
    const id = await submitEvent(withJs, title);
    const context = await browser.newContext({ javaScriptEnabled: false, baseURL: baseURL! });
    const page = await context.newPage();
    await ownIp(page);
    await signIn(page, await ensureAdmin());
    await chooseAndReject(page, [title]);
    await page.getByRole('button', { name: 'Reject these events' }).click();
    await expect(page.locator('.error-summary')).toContainText('Enter why these events are not being published');
    expect(await status(id)).toBe('pending');
    await page.getByLabel('Reason').fill('Not an accessibility event.');
    await page.getByRole('button', { name: 'Reject these events' }).click();
    await expect(page.getByText('Events rejected. 1 rejected.')).toBeVisible();
    expect(await status(id)).toBe('rejected');
    expect(rejectMail(title)?.text).toContain('Not an accessibility event.');
    await context.close();
  });

  test('when every chosen event has gone, the result says none were rejected and why', async ({ page }) => {
    const deleted = `Deleted meanwhile ${uniq()}`;
    const reviewed = `Revisto ${uniq()}`;
    const ids = [await insertPendingEvent(deleted), await insertPendingEvent(reviewed, { lang: 'pt' })];
    await signIn(page, await ensureAdmin());
    await chooseAndReject(page, [deleted, reviewed]);
    await expect(page.getByRole('heading', { level: 1, name: 'Reject 2 events?' })).toBeVisible();
    await service().from('events').delete().eq('id', ids[0]!);
    await service()
      .from('events')
      .update({ status: 'approved', types: ['meetup'] })
      .eq('id', ids[1]!);
    await page.getByRole('button', { name: 'Reject these events' }).click();
    await expect(page.getByRole('heading', { level: 1, name: "Some events weren't rejected" })).toBeFocused();
    await expect(page.locator('main')).toContainText('0 events were rejected.');
    await expect(page.locator('main')).toContainText('An event that has since been deleted');
    // The title is marked with its own language.
    await expect(page.locator('main span[lang="pt"]', { hasText: reviewed })).toBeVisible();
    await expectNoAxeViolations(page, 'bulk reject all gone');
    expect(await status(ids[1]!)).toBe('approved');
  });
});
