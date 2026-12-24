import type { Page } from '@playwright/test';
import { expect, expectNoAxeViolations, test } from '../a11y/fixtures.ts';
import {
  clearOutbox,
  ensureAdmin,
  fillEventForm,
  insertPendingEvent,
  ownIp,
  sentEmails,
  service,
  signIn,
  smallTargets,
  uniq,
} from './support.ts';

const trust = async (email: string) => {
  const { error } = await service().from('trusted_emails').insert({ email });
  if (error) throw error;
};
const flagsOf = async (title: string) =>
  (await service().from('events').select('status, flags').eq('title', title).single()).data;

/** Sends the form on the page over and over, until this connection is told to wait. */
async function useUpLimit(page: Page, ip: string, path: string, changes: Record<string, string>, message: string) {
  const fields = await page
    .locator(`form[action="${path}"]`)
    .evaluate((f: HTMLFormElement) => [...new FormData(f)].map(([k, v]) => [k, String(v)]));
  const body = new URLSearchParams(fields as string[][]);
  for (const [k, v] of Object.entries(changes)) body.set(k, v);
  for (let i = 0; i < 40; i++) {
    const res = await page.request.post(path, {
      headers: {
        origin: new URL(page.url()).origin,
        'content-type': 'application/x-www-form-urlencoded',
        'x-test-client-ip': ip,
      },
      data: body.toString(),
    });
    if ((await res.text()).includes(message)) return;
  }
  throw new Error('The limit was never reached');
}

test.describe('trusted emails', () => {
  // page.request doesn't send the page's extra headers, so tests that use it need the address too.
  let ip = '';
  test.beforeEach(async ({ page }) => {
    ip = await ownIp(page);
  });
  test.afterAll(async () => {
    await service().from('trusted_emails').delete().like('email', 'trusted-e2e-%');
  });

  test('admins add and remove them in Settings', async ({ page }) => {
    const email = `trusted-e2e-${uniq()}@example.test`;
    await signIn(page, await ensureAdmin(), '/admin/settings');
    const add = page.getByRole('button', { name: 'Add trusted email' });
    await page.getByLabel('Email address to trust').fill('nope');
    await add.click();
    await expect(page.locator('.error-summary')).toContainText('Enter an email address in the right format');
    await page.locator('.error-summary').getByRole('link').click();
    await expect(page.getByLabel('Email address to trust')).toBeFocused();
    await expect(page.getByLabel('Email address to trust')).toHaveValue('nope');
    await page.getByLabel('Email address to trust').fill(`${'a'.repeat(250)}@example.test`);
    await add.click();
    await expect(page.locator('.error-summary')).toContainText('254 characters or fewer');

    clearOutbox();
    await page.getByLabel('Email address to trust').fill(email);
    await page.keyboard.press('Enter');
    await expect(page.getByText('Trusted email added.')).toBeVisible();
    // The address isn't put in the page address, which gets logged.
    await expect(page).toHaveURL(/\/admin\/settings\?saved=trusted-added(#f-trusted_email)?$/);
    await expectNoAxeViolations(page, 'trusted emails');
    expect(await smallTargets(page)).toEqual([]);

    // A new mistake doesn't sit beside the old success message.
    await add.click();
    await expect(page.locator('.error-summary')).toContainText('Enter an email address to trust');
    await expect(page.getByText('Trusted email added.')).toHaveCount(0);

    await page.getByRole('button', { name: `Remove ${email}` }).click();
    await expect(page.getByText('Trusted email removed.')).toBeVisible();
    await expect(page.getByText(email)).toHaveCount(0);
    // Admins hear about each change, but not about the mistakes above.
    const notices = sentEmails().filter((m) => m.to === 'admin@calenda11y.test' && m.text.includes(email));
    expect(notices.map((m) => m.subject).sort()).toEqual(['Trusted email added', 'Trusted email removed']);
  });

  test("a saved change says when admins couldn't be emailed about it", async ({ page }) => {
    const message = "at least one admin couldn't be emailed";
    await signIn(page, await ensureAdmin(), '/admin/settings?saved=on&email=failed');
    await expect(page.getByText(message)).toBeVisible();
    await expectNoAxeViolations(page, 'settings saved without an email');
    await page.goto('/admin/sources?saved=1&email=failed');
    await expect(page.getByText(message)).toBeVisible();
    await expectNoAxeViolations(page, 'source saved without an email');
    await page.goto('/admin/settings?saved=on');
    await expect(page.getByText(message)).toHaveCount(0);
  });

  test('a long address wraps at 320px, and a typed one comes back after signing in again', async ({ page }) => {
    const admin = await ensureAdmin();
    await trust(`trusted-e2e-${'x'.repeat(200)}${uniq()}@example.test`);
    await signIn(page, admin, '/admin/settings');
    await page.setViewportSize({ width: 320, height: 700 });
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth),
    ).toBeLessThanOrEqual(0);

    const email = `trusted-e2e-${uniq()}@example.test`;
    await page.getByLabel('Email address to trust').fill(email);
    // Signed out without losing the draft cookie, as an expired session is.
    const cookies = await page.context().cookies();
    await page.context().clearCookies();
    await page.context().addCookies(cookies.filter((c) => !c.name.startsWith('sb-')));
    await page.getByRole('button', { name: 'Add trusted email' }).click();
    await expect(page).toHaveURL(/\/admin\/login\?next=.*&expired=1$/);
    await signIn(page, admin, '/admin/settings');
    await expect(page.getByText('so we kept the address')).toBeVisible();
    await expect(page.getByLabel('Email address to trust')).toHaveValue(email);
  });

  test('skip the hidden bot trap, the spam check and the limits', async ({ page }) => {
    const email = `trusted-e2e-${uniq()}@example.test`;
    await trust(email);
    const title = `Trusted ${uniq()}`;
    await page.goto('/submit');
    await fillEventForm(page, { title, email });
    await useUpLimit(
      page,
      ip,
      '/submit',
      { submitter_email: `someone-${uniq()}@example.test` },
      'You have added a lot of events',
    );
    await page.locator('#website').evaluate((el: HTMLInputElement) => (el.value = 'filled in by an agent'));
    await page.getByRole('button', { name: 'Continue' }).click();
    await page.getByRole('button', { name: 'Send for review' }).click();
    await expect(page).toHaveURL(/\/submit\/done$/);
    expect(await flagsOf(title)).toEqual({ status: 'pending', flags: [] });
  });

  test("changing to another address on the way doesn't keep the trust", async ({ page }) => {
    const email = `trusted-e2e-${uniq()}@example.test`;
    await trust(email);
    const title = `No longer trusted ${uniq()}`;
    await page.goto('/submit');
    await fillEventForm(page, { title, email });
    await page.getByRole('button', { name: 'Continue' }).click();
    await page.getByRole('button', { name: 'Change your email address' }).click();
    await page.getByLabel('Your email address').fill(`someone-${uniq()}@example.test`);
    await page.getByRole('button', { name: 'Continue' }).click();
    await page.getByRole('button', { name: 'Send for review' }).click();
    await expect(page).toHaveURL(/\/submit\/done$/);
    expect(await flagsOf(title)).toEqual({ status: 'pending', flags: ['captcha_unverified'] });
  });

  test('skip the limit on reports', async ({ page }) => {
    const email = `trusted-e2e-${uniq()}@example.test`;
    await trust(email);
    const path = `/report/${
      (
        await service()
          .from('events')
          .select('slug')
          .eq(
            'id',
            await insertPendingEvent(`Reported ${uniq()}`, { status: 'approved', types: ['meetup'], flags: [] }),
          )
          .single()
      ).data!.slug
    }`;
    const check = async (address: string) => {
      await page.goto(path);
      await page.getByRole('radio', { name: /spam/ }).check();
      await page.getByLabel(/^Your email address/).fill(address);
      await page.getByRole('button', { name: 'Continue' }).click();
    };
    await check(`someone-${uniq()}@example.test`);
    await useUpLimit(page, ip, path, { step: 'confirm' }, 'You have sent a lot of reports');
    await check(email);
    await page.getByRole('button', { name: 'Send report' }).click();
    await expect(page.getByRole('heading', { name: 'Report sent' })).toBeVisible();
  });
});
