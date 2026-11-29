import type { Page } from '@playwright/test';
import { expect, expectNoAxeViolations, expectValidHtml, test } from '../a11y/fixtures.ts';
import { ownIp } from './support.ts';

const DATE_KEYS = ['range', 'from', 'to', 'month', 'when', 'page'];

/** Every subscription address the page offers, as path + query. */
async function methodUrls(page: Page) {
  const rel = (u: string) => {
    const url = new URL(u.replace(/^webcal:/, 'https:'));
    return url.pathname + url.search;
  };
  return {
    webcal: rel((await page.getByRole('link', { name: 'Subscribe in my calendar app' }).getAttribute('href'))!),
    ics: rel(await page.getByLabel('Calendar feed address').inputValue()),
    cfp: rel(await page.getByLabel('Speaking deadlines feed address').inputValue()),
    rss: rel((await page.getByRole('link', { name: /^RSS feed of/ }).getAttribute('href'))!),
    newRss: rel((await page.getByRole('link', { name: 'just added and changed' }).getAttribute('href'))!),
    email: (await page.getByRole('link', { name: 'Get events by email' }).getAttribute('href'))!,
  };
}

const summary = (page: Page) => page.locator('#subscribe-summary');

async function filterPortugalWithCaptions(page: Page) {
  const form = page.getByRole('search', { name: 'Choose events to subscribe to' });
  await form.getByLabel('Country').selectOption('PT');
  await form.locator('summary', { hasText: 'More filters' }).click();
  await form.getByLabel('Live captions').check();
  await form.getByRole('button', { name: 'Use these choices' }).click();
  await page.waitForURL(/\/subscribe\?/);
}

test.describe('the Subscribe page filters', () => {
  test.beforeEach(async ({ page }) => {
    await ownIp(page);
  });

  test('filtering on the page itself updates the summary and every address', async ({ page }) => {
    await page.goto('/subscribe');
    await expect(summary(page)).toContainText("You're subscribing to all events");
    await expect(summary(page)).not.toBeFocused();
    await filterPortugalWithCaptions(page);

    const q = new URL(page.url()).searchParams;
    expect(q.get('country')).toBe('PT');
    expect(q.getAll('access')).toEqual(['captions']);
    await expect(summary(page)).toContainText('events in Portugal with live captions');
    await expect(summary(page)).toBeFocused();

    const urls = await methodUrls(page);
    expect(urls.webcal).toBe('/feeds/events.ics?country=PT&access=captions');
    expect(urls.ics).toBe('/feeds/events.ics?country=PT&access=captions');
    expect(urls.cfp).toBe('/feeds/cfp.ics?country=PT&access=captions');
    expect(urls.rss).toBe('/feeds/events.rss?country=PT&access=captions');
    expect(urls.newRss).toBe('/feeds/new.rss?country=PT&access=captions');
    expect(urls.email).toBe('/subscribe/email?country=PT&access=captions');
  });

  test('works without JavaScript', async ({ browser, baseURL }) => {
    const context = await browser.newContext({ javaScriptEnabled: false, baseURL: baseURL! });
    const page = await context.newPage();
    await ownIp(page);
    await page.goto('/subscribe');
    await filterPortugalWithCaptions(page);
    await expect(summary(page)).toContainText('events in Portugal with live captions');
    expect((await methodUrls(page)).ics).toBe('/feeds/events.ics?country=PT&access=captions');
    await context.close();
  });

  test('arriving from the list fills in the form, and the list says the filters come along', async ({ page }) => {
    await page.goto('/?country=online&format=hybrid');
    await expect(page.locator('p', { hasText: 'Subscribe to these events' })).toContainText('(it keeps your filters)');
    await page.getByRole('link', { name: 'Subscribe to these events' }).click();
    const form = page.getByRole('search', { name: 'Choose events to subscribe to' });
    await expect(form.getByLabel('Country')).toHaveValue('online');
    await expect(form.getByLabel('In person and online', { exact: true })).toBeChecked();
    await expect(summary(page)).toBeFocused();
  });

  test('dates never come along to a subscription', async ({ page }) => {
    await page.goto('/?range=3-months&country=PT');
    const href = (await page.getByRole('link', { name: 'Subscribe to these events' }).getAttribute('href'))!;
    const keys = [...new URL(href, 'https://x.test').searchParams.keys()];
    for (const k of DATE_KEYS) expect(keys, href).not.toContain(k);

    await page.goto('/subscribe?range=2027-03&from=2027-01-01&to=2027-12-31&month=2027-03&when=any&page=2&country=PT');
    await expect(summary(page)).toHaveText(/You're subscribing to events in Portugal\./);
    for (const [name, u] of Object.entries(await methodUrls(page))) {
      expect(u, name).toMatch(/\?country=PT$/);
    }
  });

  test('an old feed address with dates still uses them', async ({ request }) => {
    const all = await (await request.get('/feeds/events.ics?country=PT')).text();
    const dated = await (await request.get('/feeds/events.ics?country=PT&from=2099-01-01')).text();
    expect(all).toContain('BEGIN:VEVENT');
    expect(dated).not.toContain('BEGIN:VEVENT');
  });

  test('one matching place is chosen straight away and kept in every address', async ({ page }) => {
    await page.goto('/subscribe?near=Chatham&within=10&online=include');
    await page.waitForURL((u) => u.searchParams.get('at') === '51.3807,0.5214');
    await expect(summary(page)).toContainText('within 10 miles of Chatham, Kent, United Kingdom, and online events');
    for (const [name, u] of Object.entries(await methodUrls(page))) {
      const q = new URL(u, 'https://x.test').searchParams;
      expect(q.get('at'), name).toBe('51.3807,0.5214');
      expect(q.get('u'), name).toBe('mi');
      expect(q.get('within'), name).toBe('10');
      expect(q.get('online'), name).toBe('include');
    }
    await expect(page.getByRole('link', { name: 'OpenStreetMap' }).first()).toBeVisible();
  });

  test('several matching places: choose one first, then get the links', async ({ page }) => {
    await page.goto('/subscribe?near=Medway');
    const which = page.getByRole('region', { name: 'Which Medway?' });
    await expect(which).toBeFocused();
    await expect(page.getByRole('link', { name: 'Subscribe in my calendar app' })).toHaveCount(0);
    await expect(page.getByText('Choose a place above to get your subscription links.')).toBeVisible();
    await expect(summary(page)).toHaveCount(0);
    await which.getByRole('link', { name: 'Medway, Kent, United Kingdom' }).click();
    await expect(summary(page)).toContainText('within 25 miles of Medway, Kent, United Kingdom');
    expect(new URL((await methodUrls(page)).ics, 'https://x.test').searchParams.get('at')).toBe('51.38,0.52');
  });

  test('several matching places work without JavaScript', async ({ browser, baseURL }) => {
    const context = await browser.newContext({ javaScriptEnabled: false, baseURL: baseURL! });
    const page = await context.newPage();
    await ownIp(page);
    await page.goto('/subscribe?near=Medway');
    await page.getByRole('link', { name: 'Medway, Kent, United Kingdom' }).click();
    await expect(summary(page)).toContainText('within 25 miles of Medway, Kent, United Kingdom');
    await context.close();
  });

  test('an unknown place or a wrong distance is an error, with no links until it is fixed', async ({ page }) => {
    await page.goto('/subscribe?near=Atlantis');
    const errors = page.locator('.error-summary');
    await expect(errors).toBeFocused();
    await expect(errors).toContainText("We couldn't find that place");
    await errors.getByRole('link', { name: /We couldn't find that place/ }).click();
    await expect(page.getByLabel('Near')).toBeFocused();
    await expect(page.getByRole('link', { name: 'Subscribe in my calendar app' })).toHaveCount(0);
    await expect(page.getByText('Fix the errors above to get your subscription links.')).toBeVisible();

    await page.goto('/subscribe?near=Lisbon&within=999');
    await expect(page).toHaveURL(/within=999/);
    await expect(errors).toContainText('Choose a distance from the list');
    await expect(summary(page)).toHaveCount(0);
    await expect(page.getByRole('link', { name: 'Subscribe in my calendar app' })).toHaveCount(0);
  });

  test('fixing a wrong distance looks up an edited place, not the old position', async ({ page }) => {
    // London's position, but "Near" now says Lisbon and the distance is wrong.
    await page.goto('/subscribe?near=Lisbon&near_from=London&at=51.5,-0.12&u=km&within=999');
    await expect(page.locator('.error-summary')).toContainText('Choose a distance from the list');
    await page.getByLabel('Within').selectOption('50');
    await page.getByRole('button', { name: 'Use these choices' }).click();
    await page.waitForURL((u) => u.searchParams.get('at') === '38.7223,-9.1393');
    await expect(summary(page)).toContainText('within 50 km of Lisbon, Portugal');
  });

  test('the speaking deadlines feed keeps the place but not "open for speakers"', async ({ page }) => {
    await page.goto(
      '/subscribe?cfp=open&near=Chatham%2C%20Kent%2C%20United%20Kingdom&at=51.3807,0.5214&u=mi&within=25',
    );
    const urls = await methodUrls(page);
    const cfp = new URL(urls.cfp, 'https://x.test').searchParams;
    expect(cfp.get('cfp')).toBeNull();
    expect(cfp.get('at')).toBe('51.3807,0.5214');
    expect(new URL(urls.ics, 'https://x.test').searchParams.get('cfp')).toBe('open');
  });

  test('the list offers no subscription while a place is still to be chosen', async ({ page }) => {
    await page.goto('/?near=Medway');
    await expect(page.getByRole('link', { name: 'Subscribe to these events' })).toHaveCount(0);
  });

  test('the email section says which choices email cannot keep', async ({ page }) => {
    const note = page.locator('#email-note');
    await page.goto('/subscribe?country=PT');
    await expect(note).toHaveCount(0);
    await page.goto('/subscribe?price=free&access=captions');
    await expect(note).toContainText('price');
    await expect(note).toContainText('access provisions');
    await page.goto('/subscribe?cfp=open');
    await expect(note).toContainText('calls for speakers');
  });

  for (const path of ['/subscribe?near=Medway', '/subscribe?price=free', '/subscribe?near=Atlantis']) {
    test(`${path} passes axe and is valid HTML`, async ({ page }) => {
      await page.goto(path);
      await expectNoAxeViolations(page, path);
      await expectValidHtml(page, path);
    });
  }
});
