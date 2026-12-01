import { createHash } from 'node:crypto';
import type { Page } from '@playwright/test';
import { expect, expectNoAxeViolations, expectValidHtml, test } from '../a11y/fixtures.ts';
import { openAllFilters, smallTargets } from './support.ts';

const toggle = (page: Page) => page.locator('#filters-toggle');
const panel = (page: Page) => page.locator('#filters-panel');
const focusedId = (page: Page) => page.evaluate(() => document.activeElement?.id ?? '');

test.describe('filter panel', () => {
  test('wide screens: open beside the results, and the button hides it', async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.goto('/');
    await expect(toggle(page)).toBeVisible();
    await expect(toggle(page)).toHaveAccessibleName('Hide filters');
    await expect(toggle(page)).toHaveAttribute('aria-expanded', 'true');
    await expect(toggle(page)).toHaveAttribute('aria-controls', 'filters-panel');
    await expect(panel(page)).toBeVisible();
    const p = (await panel(page).boundingBox())!;
    const first = (await page.locator('.event').first().boundingBox())!;
    expect(p.x + p.width).toBeLessThanOrEqual(first.x);
    expect(first.y).toBeLessThan(p.y + p.height);
    const narrow = first.width;

    await toggle(page).click();
    await expect(toggle(page)).toHaveAttribute('aria-expanded', 'false');
    await expect(toggle(page)).toHaveAccessibleName('Show filters');
    await expect(panel(page)).toBeHidden();
    expect((await page.locator('.event').first().boundingBox())!.width).toBeGreaterThan(narrow);

    await toggle(page).click();
    await expect(toggle(page)).toHaveAttribute('aria-expanded', 'true');
    await expect(panel(page)).toBeVisible();
  });

  test('narrow screens: closed, counted, and one Tab reaches the results', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto('/?format=online&price=free');
    await expect(panel(page)).toBeHidden();
    await expect(toggle(page)).toHaveAttribute('aria-expanded', 'false');
    await expect(toggle(page)).toHaveAccessibleName('Show filters 2 applied');
    await toggle(page).focus();
    await page.keyboard.press('Tab');
    const where = await page.evaluate(() => ({
      inPanel: !!document.activeElement?.closest('#filters-panel'),
      inResults: !!document.activeElement?.closest('.filter-layout__results'),
    }));
    expect(where).toEqual({ inPanel: false, inResults: true });
    await toggle(page).click();
    await expect(panel(page)).toBeVisible();
    await expect(toggle(page)).toHaveAccessibleName('Hide filters');
  });

  test('only sections with a choice start open, and they show how many', async ({ page }) => {
    await page.goto('/?format=online&format=hybrid');
    const format = page.locator('details.filters__section', { has: page.locator('summary', { hasText: 'Format' }) });
    await expect(format).toHaveAttribute('open', '');
    await expect(format.locator('summary')).toHaveAccessibleName('Format 2 chosen');
    await expect(format.locator('summary [aria-hidden]')).toHaveText('(2)');
    for (const name of ['Location', 'Event type', 'Speaking', 'More filters']) {
      await expect(
        page.locator('details.filters__section', { has: page.locator('summary', { hasText: name }) }),
      ).not.toHaveAttribute('open', '');
    }
  });

  test('counts only real choices: no repeats, nothing unknown', async ({ page }) => {
    await page.goto('/?format=online&format=online&type=nope&access=captions&access=captions');
    const section = (name: string) =>
      page.locator('details.filters__section', { has: page.locator('summary', { hasText: name }) });
    await expect(section('Format').locator('summary')).toHaveAccessibleName('Format 1 chosen');
    await expect(section('Event type').locator('summary')).toHaveAccessibleName('Event type');
    // Still open, to show its error.
    await expect(section('Event type')).toHaveAttribute('open', '');
    await expect(section('More filters').locator('summary')).toHaveAccessibleName('More filters 1 chosen');
  });

  for (const c of [
    { qs: 'format=nope', message: 'Choose a format from the list', section: 'Format', target: 'f-format' },
    { qs: 'from=nope', message: 'Enter the start date', section: 'More filters', target: 'f-from' },
  ]) {
    test(`an error (${c.qs}) opens the panel and its section, and its link reopens them`, async ({ page }) => {
      await page.setViewportSize({ width: 390, height: 844 });
      await page.goto(`/?${c.qs}`);
      const section = page.locator('details.filters__section', {
        has: page.locator('summary', { hasText: c.section }),
      });
      await expect(panel(page)).toBeVisible();
      await expect(section).toHaveAttribute('open', '');
      // Closed again by the visitor, then the error link still reaches the field.
      await section.locator('summary').click();
      await toggle(page).click();
      await expect(panel(page)).toBeHidden();
      await page.locator('.error-summary a', { hasText: c.message }).click();
      await expect(panel(page)).toBeVisible();
      await expect(toggle(page)).toHaveAttribute('aria-expanded', 'true');
      await expect(section).toHaveAttribute('open', '');
      expect(await focusedId(page)).toBe(c.target);
    });
  }

  test('applied filter tags each remove one filter', async ({ page }) => {
    await page.goto('/?format=online&format=in_person&price=free');
    const tags = page.locator('.applied-filters__list a');
    await expect(tags).toHaveCount(3);
    await page.getByRole('link', { name: 'Remove filter: Online', exact: true }).click();
    const p = new URL(page.url()).searchParams;
    expect(p.getAll('format')).toEqual(['in_person']);
    expect(p.get('price')).toBe('free');
    expect(await focusedId(page)).toBe('results-count');
  });

  test('removing a place drops its position and distance too', async ({ page }) => {
    await page.goto('/?near=Chatham%2C%20Kent%2C%20United%20Kingdom&at=51.3807,0.5214&u=mi&within=25&price=free');
    await page.getByRole('link', { name: /^Remove filter: Within 25 miles of Chatham/ }).click();
    expect([...new URL(page.url()).searchParams.keys()]).toEqual(['price']);
  });

  test('removing a tag keeps input that is still being fixed', async ({ page }) => {
    await page.goto('/?from=nope&price=free');
    await page.getByRole('link', { name: 'Remove filter: Free', exact: true }).click();
    expect(new URL(page.url()).searchParams.get('from')).toBe('nope');
    await expect(page.locator('.error-summary')).toContainText('Enter the start date');
  });

  test('tags on past events stay on past events', async ({ page }) => {
    await page.goto('/?when=past&price=free');
    await page.getByRole('link', { name: 'Remove filter: Free', exact: true }).click();
    expect(new URL(page.url()).search).toBe('?when=past');
  });

  test('reading order: results count, links, tags, then the events', async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.goto('/?format=online&price=free');
    expect(await focusedId(page)).toBe('results-count');
    const seen: string[] = [];
    for (let i = 0; i < 6; i++) {
      await page.keyboard.press('Tab');
      seen.push(await page.evaluate(() => (document.activeElement?.textContent ?? '').trim().replace(/\s+/g, ' ')));
    }
    expect(seen).toEqual([
      'Subscribe to these events',
      'see them on a month calendar',
      'Remove filter: Free ×',
      'Remove filter: Online ×',
      'Clear filters',
      ((await page.locator('.event__title a').first().textContent()) ?? '').trim().replace(/\s+/g, ' '),
    ]);
  });

  test('without JavaScript there is no button and the filters show', async ({ browser, baseURL }) => {
    const context = await browser.newContext({
      javaScriptEnabled: false,
      baseURL: baseURL!,
      viewport: { width: 390, height: 844 },
    });
    const page = await context.newPage();
    await page.goto('/');
    await expect(toggle(page)).toBeHidden();
    await expect(panel(page)).toBeVisible();
    await page.locator('summary', { hasText: 'Format' }).click();
    await page.getByRole('checkbox', { name: 'Online', exact: true }).check();
    await page.getByRole('button', { name: 'Show events' }).click();
    await expect(page).toHaveURL(/[?&]format=online/);
    await expect(page.getByRole('link', { name: 'Remove filter: Online', exact: true })).toBeVisible();
    await context.close();
  });

  for (const path of ['/', '/calendar']) {
    test(`${path}: the inline script is allowed by the CSP actually sent`, async ({ page }) => {
      await page.addInitScript(() => {
        (window as unknown as { cspViolations: string[] }).cspViolations = [];
        document.addEventListener('securitypolicyviolation', (e) =>
          (window as unknown as { cspViolations: string[] }).cspViolations.push(e.violatedDirective),
        );
      });
      const res = await page.request.get(path);
      const html = await res.text();
      const m = /<script data-filter-toggle>([\s\S]*?)<\/script>/.exec(html);
      expect(m, 'the toggle script is in the page').not.toBeNull();
      const hash = createHash('sha256').update(m![1]!, 'utf8').digest('base64');
      expect(res.headers()['content-security-policy']).toContain(`'sha256-${hash}'`);
      await page.goto(path);
      await expect(toggle(page)).toBeVisible();
      expect(await page.evaluate(() => (window as unknown as { cspViolations: string[] }).cspViolations)).toEqual([]);
    });
  }

  test('month view: the panel sits above the grid, and tags keep the month', async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 900 });
    const d = new Date();
    d.setUTCDate(1);
    d.setUTCMonth(d.getUTCMonth() + 2);
    const month = d.toISOString().slice(0, 7);
    await page.goto(`/calendar?month=${month}&price=free`);
    await expect(toggle(page)).toHaveAccessibleName('Hide filters');
    const p = (await panel(page).boundingBox())!;
    const grid = (await page.locator('#month-nav').boundingBox())!;
    expect(p.y + p.height).toBeLessThanOrEqual(grid.y);
    await expect(page.locator('.applied-filters__list a')).toHaveCount(1);
    await page.getByRole('link', { name: 'Remove filter: Free', exact: true }).click();
    expect(new URL(page.url()).search).toBe(`?month=${month}`);
  });

  test('the Subscribe page keeps its filters unfolded', async ({ page }) => {
    await page.goto('/subscribe');
    await expect(page.getByRole('checkbox', { name: 'Online', exact: true })).toBeVisible();
    await expect(toggle(page)).toHaveCount(0);
  });

  for (const width of [1280, 390]) {
    for (const path of ['/?format=online&price=free', '/calendar?price=free']) {
      test(`${path} at ${width}px, closed and fully open: axe, HTML and target size`, async ({ page }) => {
        await page.setViewportSize({ width, height: 900 });
        await page.goto(path);
        await expectNoAxeViolations(page, `${path} ${width} start`);
        expect(await smallTargets(page)).toEqual([]);
        await openAllFilters(page);
        await expectNoAxeViolations(page, `${path} ${width} open`);
        await expectValidHtml(page, path);
        expect(await smallTargets(page)).toEqual([]);
        expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(
          0,
        );
      });
    }
  }
});
