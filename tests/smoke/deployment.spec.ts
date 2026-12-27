import { expect, test } from '@playwright/test';

test.describe('deployment smoke checks', () => {
  test('security headers and CSP are in place, and no page logs a CSP violation', async ({ page, request }) => {
    const res = await request.get('/');
    const h = res.headers();
    expect(h['content-security-policy']).toContain("frame-ancestors 'none'");
    expect(h['content-security-policy']).toMatch(/script-src [^;]*'sha256-/);
    expect(h['strict-transport-security']).toContain('max-age=');
    expect(h['x-content-type-options']).toBe('nosniff');
    const problems: string[] = [];
    page.on(
      'console',
      (m) => m.type() === 'error' && /Content Security Policy/i.test(m.text()) && problems.push(m.text()),
    );
    for (const path of ['/', '/calendar', '/submit', '/subscribe', '/sponsor']) await page.goto(path);
    expect(problems).toEqual([]);
  });

  test('feeds are cached at the edge; pages (which carry display settings) and admin are not', async ({ request }) => {
    expect((await request.get('/')).headers()['cache-control']).toBe('private, no-cache');
    // Vercel keeps s-maxage for its own cache and strips it before the
    // response leaves, so check the cache itself: a repeat request is served
    // from it.
    const first = await request.get('/feeds/all.ics');
    expect(first.headers()['cache-control']).toBe('public, max-age=300');
    const repeat = await request.get('/feeds/all.ics');
    expect(repeat.headers()['x-vercel-cache']).toMatch(/^(HIT|STALE)$/);
    expect((await request.get('/admin/login')).headers()['cache-control']).toBe('private, no-store');
  });

  // Fails until Web Analytics is enabled in the Vercel project and the site is
  // deployed again. Set SMOKE_WEB_ANALYTICS=off if WEB_ANALYTICS=off.
  test('Vercel Web Analytics is switched on', async ({ request }) => {
    test.skip(process.env.SMOKE_WEB_ANALYTICS === 'off', 'WEB_ANALYTICS=off');
    const res = await request.get('/_vercel/insights/script.js');
    expect(res.status()).toBe(200);
    expect(res.headers()['content-type']).toContain('javascript');
  });

  test('test-only pages do not exist', async ({ request }) => {
    expect((await request.get('/styleguide')).status()).toBe(404);
    expect((await request.get('/sponsor/test-checkout?session=x')).status()).toBe(404);
    expect((await request.get('/api/test/stripe')).status()).toBe(404);
  });

  test('endpoints that authenticate themselves refuse bad credentials', async ({ request }) => {
    expect((await request.post('/api/cron/tick')).status()).toBe(401);
    // With sponsorship off (the default) the webhook doesn't exist; once it's
    // open, a bad signature is refused. Set SMOKE_SPONSORSHIP=open to match.
    expect(
      (await request.post('/api/stripe/webhook', { headers: { 'stripe-signature': 't=1,v1=x' }, data: '{}' })).status(),
    ).toBe(process.env.SMOKE_SPONSORSHIP === 'open' ? 400 : 404);
    expect((await request.post('/api/resend/webhook', { data: '{}' })).status()).toBe(401);
  });

  test('cross-site form posts are blocked', async ({ request }) => {
    expect(
      (
        await request.post('/settings', { headers: { origin: 'https://evil.example' }, form: { theme: 'dark' } })
      ).status(),
    ).toBe(403);
  });

  test('cookies are secure', async ({ page }) => {
    await page.goto('/settings');
    await page.getByRole('radio', { name: /^Dark/ }).check();
    await page.getByRole('button', { name: 'Save display settings' }).click();
    const cookie = (await page.context().cookies()).find((c) => c.name === 'display');
    expect(cookie).toMatchObject({ secure: true, httpOnly: true, sameSite: 'Lax' });
  });
});
