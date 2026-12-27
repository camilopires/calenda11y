/**
 * Visit counting, against the second server, which has WEB_ANALYTICS=on (see
 * playwright.config.ts). Vercel's own script only exists on Vercel, so a small
 * stand-in sends what the real one would: the address after our beforeSend.
 */
import type { Page } from '@playwright/test';
import { expect, test } from '../a11y/fixtures.ts';

const SCRIPT = '/_vercel/insights/script.js';
const STAND_IN = `
  const queued = window.vaq || [];
  const beforeSend = queued.find(([type]) => type === 'beforeSend')[1];
  const event = beforeSend({ type: 'pageview', url: location.href });
  fetch('/_vercel/insights/view', { method: 'POST', body: JSON.stringify({ o: event.url }) });
`;

async function watch(page: Page) {
  const scripts: string[] = [];
  const cspErrors: string[] = [];
  page.on('console', (m) => /Content Security Policy/i.test(m.text()) && cspErrors.push(m.text()));
  await page.route(`**${SCRIPT}`, (route) => {
    scripts.push(route.request().headers().referer ?? '');
    return route.fulfill({ contentType: 'text/javascript', body: STAND_IN });
  });
  await page.route('**/_vercel/insights/view', (route) => route.fulfill({ status: 200, body: '' }));
  return { scripts, cspErrors };
}

test.describe('visit counting', () => {
  test('sends the page address without private links, in the body or the headers', async ({ page }) => {
    const { scripts, cspErrors } = await watch(page);
    const view = page.waitForRequest('**/_vercel/insights/view');
    await page.goto('/subscribe/unsubscribe?token=secret');
    const request = await view;
    const origin = new URL(page.url()).origin;
    expect(request.postDataJSON()).toEqual({ o: `${origin}/subscribe/unsubscribe` });
    expect((await request.allHeaders()).referer).toBe(`${origin}/`);
    expect(scripts).toEqual([`${origin}/`]);
    expect(cspErrors).toEqual([]);
  });

  test('leaves out admin pages', async ({ page }) => {
    const { scripts } = await watch(page);
    await page.goto('/admin/login', { waitUntil: 'networkidle' });
    expect(scripts).toEqual([]);
  });
});
