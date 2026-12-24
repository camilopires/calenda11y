/**
 * Maintenance mode: while it's on, visitors without the password see one
 * "down for maintenance" page; admin, the scheduler, webhooks, email links,
 * sponsor management, display settings, feeds and robots.txt keep working. The setting
 * is global, so each test starts from a known state and restores it.
 */
import type { Page } from '@playwright/test';
import { expect, expectNoAxeViolations, expectValidHtml, test } from '../a11y/fixtures.ts';
import { hashPassword } from '../../src/lib/security/password.ts';
import { clearOutbox, ensureAdmin, ownIp, sentEmails, service, signIn, smallTargets, uniq } from './support.ts';

const PASSWORD = 'test-maintenance-pw';
const CRON_SECRET = 'local-development-only-not-for-production';
const COOKIE = 'maintenance_pass';

async function setMaintenance(on: boolean, password: string | null = on ? PASSWORD : null) {
  const { data, error } = await service()
    .from('site_settings')
    .update({ maintenance: on, maintenance_password_hash: password ? await hashPassword(password) : null })
    .eq('id', true)
    .select('id');
  if (error) throw error;
  expect(data).toHaveLength(1);
}

const linkIn = (text: string, path: string) => new URL(new RegExp(`https?://\\S+${path}\\S*`).exec(text)![0]);

// Requests sent with page.request don't carry the page's test IP, so give
// each test's direct posts their own, or rate limits would carry over.
const ownIpHeader = () => ({
  'x-test-client-ip': `10.${[0, 0, 0].map(() => Math.floor(Math.random() * 255)).join('.')}`,
});

async function enterPassword(page: Page, password: string) {
  await page.getByLabel('Password').fill(password);
  await page.getByRole('button', { name: 'Continue' }).click();
}

test.describe('maintenance mode', () => {
  test.beforeEach(async ({ page }) => {
    await setMaintenance(false);
    await ownIp(page);
    clearOutbox();
  });
  test.afterEach(async () => {
    await setMaintenance(false);
  });

  test('public pages show the maintenance page, with a 503', async ({ page, request }) => {
    await setMaintenance(true);
    for (const path of ['/', '/calendar', '/submit', '/about', '/events/lisbon-inclusive-design-meetup']) {
      const res = await request.get(path, { maxRedirects: 0 });
      expect(res.status(), path).toBe(503);
      expect(res.headers()['retry-after'], path).toBe('3600');
      expect(res.headers()['cache-control'], path).toBe('no-store');
      expect(await res.text(), path).toContain('calenda11y is down for maintenance');
    }
    await page.goto('/calendar');
    await expect(page).toHaveURL(/\/calendar$/);
    await expect(page.getByRole('heading', { level: 1, name: 'calenda11y is down for maintenance' })).toBeVisible();
    await expect(page.locator('meta[name="robots"]')).toHaveAttribute('content', 'noindex');
    await expectNoAxeViolations(page, 'maintenance');
    await expectValidHtml(page, '/');
    expect(await smallTargets(page)).toEqual([]);
  });

  test('the right password lets this browser use the site', async ({ page, baseURL }) => {
    await setMaintenance(true);
    await page.goto('/calendar?view=list');
    await enterPassword(page, 'wrong');
    await expect(page).toHaveTitle(/^Error: /);
    await expect(page.locator('.error-summary')).toBeFocused();
    await expect(page.locator('.error-summary')).toContainText('Enter the correct password');
    await expectNoAxeViolations(page, 'maintenance wrong password');
    await enterPassword(page, '');
    await expect(page.locator('.error-summary')).toContainText('Enter the password');

    await enterPassword(page, PASSWORD);
    await expect(page).toHaveURL(/\/calendar\?view=list$/);
    await expect(page.getByRole('heading', { level: 1, name: 'calenda11y is down for maintenance' })).toHaveCount(0);
    expect((await page.request.get('/')).status()).toBe(200);

    const cookie = (await page.context().cookies(baseURL!)).find((c) => c.name === COOKIE)!;
    expect(cookie.httpOnly).toBe(true);
    expect(cookie.sameSite).toBe('Lax');
    expect(cookie.path).toBe('/');
    expect(cookie.expires * 1000 - Date.now()).toBeGreaterThan(29 * 86_400_000);
  });

  test('changing the password locks out browsers that had the old one', async ({ page }) => {
    await setMaintenance(true);
    await page.goto('/');
    await enterPassword(page, PASSWORD);
    expect((await page.request.get('/')).status()).toBe(200);
    await setMaintenance(true, 'a-different-password');
    expect((await page.request.get('/')).status()).toBe(503);
  });

  test('turning it off opens the site to everyone', async ({ request }) => {
    await setMaintenance(true);
    expect((await request.get('/')).status()).toBe(503);
    await setMaintenance(false);
    expect((await request.get('/')).status()).toBe(200);
    // The maintenance page itself only exists while it's on.
    const res = await request.get('/maintenance', { maxRedirects: 0 });
    expect(res.status()).toBe(303);
    expect(res.headers().location).toBe('/');
  });

  test('a form sent to another page during maintenance is not processed', async ({ page, baseURL }) => {
    await setMaintenance(true);
    const title = `Sent during maintenance ${uniq()}`;
    const res = await page.request.post('/submit', {
      headers: { origin: baseURL! },
      form: { step: 'check', title, password: PASSWORD },
      maxRedirects: 0,
    });
    expect(res.status()).toBe(503);
    const html = await res.text();
    expect(html).toMatch(/Your answers weren(&#39;|')t sent/);
    // Not treated as a password attempt either.
    expect(html).not.toContain('Enter the correct password');
    expect(res.headers()['set-cookie'] ?? '').not.toContain(COOKIE);
    const { data } = await service().from('events').select('id').eq('title', title);
    expect(data).toEqual([]);
  });

  test('the password form refuses posts from other websites', async ({ page }) => {
    await setMaintenance(true);
    const res = await page.request.post('/maintenance', {
      headers: { origin: 'https://evil.example' },
      form: { password: PASSWORD, next: '/' },
      maxRedirects: 0,
    });
    expect(res.status()).toBe(403);
  });

  test('never sends you to another website after the password', async ({ page, baseURL }) => {
    await setMaintenance(true);
    const ip = ownIpHeader();
    for (const next of ['//evil.example/', 'https://evil.example/', '/\\evil.example']) {
      const res = await page.request.post('/maintenance', {
        headers: { origin: baseURL!, ...ip },
        form: { password: PASSWORD, next },
        maxRedirects: 0,
      });
      expect(res.status(), next).toBe(303);
      expect(res.headers().location, next).toBe('/');
    }
  });

  test('too many wrong passwords from one connection are turned away', async ({ page, baseURL }) => {
    await setMaintenance(true);
    const ip = ownIpHeader();
    const post = (password: string) =>
      page.request.post('/maintenance', {
        headers: { origin: baseURL!, ...ip },
        form: { password, next: '/' },
        maxRedirects: 0,
      });
    for (let i = 0; i < 10; i++) expect((await post('wrong')).status()).toBe(503);
    const busy = await post(PASSWORD);
    expect(busy.status()).toBe(503);
    expect(await busy.text()).toContain('Too many tries from this connection');
    expect(busy.headers()['set-cookie'] ?? '').not.toContain(COOKIE);
  });

  test('admin, the scheduler, webhooks, feeds and display settings keep working', async ({ request, page }) => {
    await setMaintenance(true);
    expect((await request.get('/admin/login')).status()).toBe(200);
    expect((await request.get('/feeds/all.ics')).status()).toBe(200);
    expect((await request.get('/events/lisbon-inclusive-design-meetup.ics')).status()).toBe(200);
    expect((await request.get('/settings')).status()).toBe(200);
    // A 5xx robots.txt makes Google pause crawling the whole site.
    const robots = await request.get('/robots.txt');
    expect(robots.status()).toBe(200);
    expect(await robots.text()).toContain('Sitemap: ');
    expect((await request.post('/api/cron/tick')).status()).toBe(401);
    expect(
      (await request.post('/api/cron/tick', { headers: { authorization: `Bearer ${CRON_SECRET}` } })).status(),
    ).toBe(200);
    // Unsigned webhooks are refused by the webhook itself, not the maintenance page.
    expect((await request.post('/api/resend/webhook', { data: '{}' })).status()).toBe(401);
    expect((await request.post('/api/stripe/webhook', { data: '{}' })).status()).toBe(400);
    await signIn(page, await ensureAdmin());
    await expect(page.getByRole('heading', { level: 1, name: 'Events' })).toBeVisible();
  });

  test('emailed links to confirm, change and leave the email keep working', async ({ page, request }) => {
    const email = `maint-${uniq()}@example.test`;
    await page.goto('/subscribe/email?country=PT');
    await page.getByLabel('Email address').fill(email);
    await page.getByRole('radio', { name: /^Weekly/ }).check();
    await page.getByRole('button', { name: 'Continue' }).click();
    await page.getByRole('button', { name: 'Sign up' }).click();
    const confirmUrl = linkIn(sentEmails().find((m) => m.to === email)!.text, '/subscribe/confirm');

    await setMaintenance(true);
    await page.goto(confirmUrl.pathname + confirmUrl.search);
    await page.getByRole('button', { name: 'Confirm my emails' }).click();
    await expect(page.getByRole('heading', { name: "You're signed up" })).toBeVisible();
    const manage = new URL((await page.getByRole('link', { name: 'Change what you get' }).getAttribute('href'))!);
    await page.goto(manage.pathname + manage.search);
    await page.getByRole('radio', { name: /^Monthly/ }).check();
    await page.getByRole('button', { name: 'Save my choices' }).click();
    await expect(page.getByText(/Saved. You'll now get a monthly email/)).toBeVisible();

    const href = await page.getByRole('link', { name: 'Unsubscribe' }).getAttribute('href');
    const token = new URL(href!, 'http://x').searchParams.get('token')!;
    const res = await request.post(`/api/unsubscribe?token=${encodeURIComponent(token)}`, {
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      data: 'List-Unsubscribe=One-Click',
      maxRedirects: 0,
    });
    expect(res.status()).toBe(200);
    const { data } = await service().from('digest_subscribers').select('id').eq('email', email);
    expect(data).toEqual([]);
  });

  test('admins turn it on and off, and set the password, in Settings', async ({ page, request }) => {
    clearOutbox();
    await signIn(page, await ensureAdmin(), '/admin/settings');
    await expect(page.getByRole('heading', { level: 1, name: 'Settings' })).toBeVisible();
    await expectNoAxeViolations(page, 'admin settings');

    // It can't be turned on before a password is set.
    await page.getByRole('radio', { name: 'On', exact: true }).check();
    await page.getByRole('button', { name: 'Save maintenance mode' }).click();
    await expect(page.locator('.error-summary')).toContainText('Set a maintenance password first');
    expect((await request.get('/')).status()).toBe(200);

    // Passwords are at least 8 characters, and never shown again.
    await page.getByLabel('New maintenance password').fill('short');
    await page.getByRole('button', { name: 'Save password' }).click();
    await expect(page.locator('.error-summary')).toContainText('at least 8 characters');
    await expect(page.getByLabel('New maintenance password')).toHaveValue('');
    await expectNoAxeViolations(page, 'admin settings errors');

    await page.getByLabel('New maintenance password').fill(PASSWORD);
    await page.getByRole('button', { name: 'Save password' }).click();
    await expect(page.getByText('Password saved.')).toBeVisible();
    await expect(page.getByLabel('New maintenance password')).toHaveValue('');
    // Reloading after saving doesn't save it again (which would sign everyone out).
    const hashNow = async () =>
      (await service().from('site_settings').select('maintenance_password_hash').single()).data!
        .maintenance_password_hash;
    const saved = await hashNow();
    await expect(page).toHaveURL(/\/admin\/settings\?saved=password$/);
    await page.reload();
    expect(await hashNow()).toBe(saved);

    await page.getByRole('radio', { name: 'On', exact: true }).check();
    await page.getByRole('button', { name: 'Save maintenance mode' }).click();
    await expect(page.getByText('Maintenance mode is on.')).toBeVisible();
    expect((await request.get('/')).status()).toBe(503);

    const { data: row } = await service().from('site_settings').select('updated_by,updated_at').single();
    expect(row!.updated_by).not.toBeNull();
    expect(Date.now() - Date.parse(row!.updated_at)).toBeLessThan(60_000);

    await page.getByRole('radio', { name: 'Off', exact: true }).check();
    await page.getByRole('button', { name: 'Save maintenance mode' }).click();
    await expect(page.getByText('Maintenance mode is off.')).toBeVisible();
    expect((await request.get('/')).status()).toBe(200);

    // Saving it unchanged isn't a change.
    await page.getByRole('button', { name: 'Save maintenance mode' }).click();
    await expect(page.getByText('Maintenance mode is off.')).toBeVisible();
    const notices = sentEmails().filter((m) => m.to === 'admin@calenda11y.test' && /maintenance/i.test(m.subject));
    expect(notices.map((m) => m.subject).sort()).toEqual([
      'Maintenance mode is off',
      'Maintenance mode is on',
      'Maintenance password changed',
    ]);
    expect(JSON.stringify(notices)).not.toContain(PASSWORD);
  });

  test('the maintenance password is never kept in an admin draft', async ({ page, baseURL }) => {
    // Signed out, so the form would normally be saved as a draft for after sign-in.
    const res = await page.request.post('/admin/settings', {
      headers: { origin: baseURL! },
      form: { action: 'password', password: 'secret-never-stored' },
      maxRedirects: 0,
    });
    expect(res.status()).toBe(303);
    const { data } = await service().from('admin_drafts').select('payload').eq('path', '/admin/settings');
    expect(JSON.stringify(data)).not.toContain('secret-never-stored');
  });
});
