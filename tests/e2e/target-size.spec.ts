import { expect, test } from '../a11y/fixtures.ts';
import { ensureAdmin, signIn, smallTargets } from './support.ts';

test.describe('target size', () => {
  for (const path of [
    '/',
    '/calendar',
    '/events/lisbon-inclusive-design-meetup',
    '/submit',
    '/subscribe',
    '/subscribe?near=Medway',
    '/subscribe?price=free&cfp=open',
    '/subscribe/email',
    '/sponsor',
    '/settings',
    '/about',
    '/glossary',
    '/privacy',
    '/accessibility',
    '/countries/PT',
    '/topics',
    '/topics/testing',
    '/?topic=assistive-technology',
    '/?near=Chatham%2C%20Kent%2C%20United%20Kingdom&at=51.3807,0.5214&u=mi&within=25',
    '/?near=Medway',
  ]) {
    test(`${path}: every target is at least 44 × 44`, async ({ page }) => {
      await page.goto(path);
      expect(await smallTargets(page)).toEqual([]);
    });
  }

  test('admin pages: every target is at least 44 × 44', async ({ page }) => {
    await signIn(page, await ensureAdmin());
    for (const path of [
      '/admin',
      '/admin/sources',
      '/admin/reports',
      '/admin/jobs',
      '/admin/email-outbox',
      '/admin/sponsors',
      '/admin/settings',
    ]) {
      await page.goto(path);
      expect(await smallTargets(page), path).toEqual([]);
    }
  });
});
