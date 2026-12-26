/**
 * robots.txt and the sitemap: what search engines are told to crawl.
 */
import { expect, test } from '../a11y/fixtures.ts';

test.describe('search engines', () => {
  test('robots.txt keeps crawlers out of admin and the API and points to the sitemap', async ({ request }) => {
    const res = await request.get('/robots.txt');
    expect(res.status()).toBe(200);
    expect(res.headers()['content-type']).toBe('text/plain; charset=utf-8');
    const body = await res.text();
    expect(body).toMatch(
      /^User-agent: \*\nDisallow: \/admin\nDisallow: \/api\/\n\nSitemap: https?:\/\/\S+\/sitemap\.xml\n$/,
    );
  });

  test('the sitemap is valid and every page it lists is public, indexable and canonical', async ({
    page,
    request,
    baseURL,
  }) => {
    const res = await request.get('/sitemap.xml');
    expect(res.status()).toBe(200);
    expect(res.headers()['content-type']).toBe('application/xml; charset=utf-8');
    const xml = await res.text();

    await page.goto('/about');
    const parsed = await page.evaluate((text) => {
      const doc = new DOMParser().parseFromString(text, 'application/xml');
      const root = doc.documentElement;
      return {
        error: doc.getElementsByTagName('parsererror').length > 0,
        root: root.localName,
        ns: root.namespaceURI,
        urls: [...root.children].map((u) => ({
          name: u.localName,
          loc: u.getElementsByTagNameNS(root.namespaceURI, 'loc')[0]?.textContent ?? null,
        })),
      };
    }, xml);
    expect(parsed.error).toBe(false);
    expect(parsed.root).toBe('urlset');
    expect(parsed.ns).toBe('http://www.sitemaps.org/schemas/sitemap/0.9');
    expect(parsed.urls.every((u) => u.name === 'url' && u.loc)).toBe(true);

    const locs = parsed.urls.map((u) => u.loc!);
    const robots = await (await request.get('/robots.txt')).text();
    const origin = new URL(/Sitemap: (\S+)/.exec(robots)![1]!).origin;
    expect(locs.every((l) => new URL(l).origin === origin)).toBe(true);
    expect(locs.map((l) => new URL(l).pathname)).toEqual(
      expect.arrayContaining(['/', '/calendar', '/events/lisbon-inclusive-design-meetup', '/countries/PT']),
    );

    for (const loc of locs) {
      const path = new URL(loc).pathname;
      const r = await request.get(new URL(path, baseURL).href, { maxRedirects: 0 });
      expect(r.status(), path).toBe(200);
      expect(r.headers()['x-robots-tag'] ?? '', path).not.toContain('noindex');
      const html = await r.text();
      expect(html, path).not.toMatch(/<meta name="robots" content="noindex"/);
      expect(/<link rel="canonical" href="([^"]+)"/.exec(html)?.[1], path).toBe(loc);
    }
  });

  test("filtered lists have no canonical link, so they aren't folded into the plain list", async ({ request }) => {
    for (const path of ['/?when=past', '/calendar?month=2030-01']) {
      expect(await (await request.get(path)).text(), path).not.toContain('rel="canonical"');
    }
  });

  test('filtered, paged and other-month lists are kept out of search results, so the topic and country pages rank instead', async ({
    request,
  }) => {
    for (const path of ['/?when=past', '/?topic=assistive-technology', '/?page=2', '/calendar?month=2030-01']) {
      const res = await request.get(path);
      expect(res.status(), path).toBe(200);
      expect(await res.text(), path).toContain('<meta name="robots" content="noindex">');
    }
  });

  test('the display settings page is kept out of search results', async ({ request }) => {
    const res = await request.get('/settings');
    expect(res.status()).toBe(200);
    expect(await res.text()).toContain('<meta name="robots" content="noindex">');
  });

  test('event pages describe the event for search engines in the head', async ({ page }) => {
    await page.goto('/events/lisbon-inclusive-design-meetup');
    const scripts = await page
      .locator('script[type="application/ld+json"]')
      .evaluateAll((els) =>
        els.map((el) => ({ inHead: el.parentElement?.localName === 'head', text: el.textContent ?? '' })),
      );
    expect(scripts).toHaveLength(1);
    expect(scripts[0]!.inHead).toBe(true);
    const data = JSON.parse(scripts[0]!.text) as Record<string, unknown>;
    expect(data['@context']).toBe('https://schema.org');
    expect(data['@type']).toBe('Event');
    expect(data.name).toBe(
      await page
        .locator('h1')
        .textContent()
        .then((t) => t?.trim()),
    );
    expect(data.url).toBe(await page.locator('link[rel="canonical"]').getAttribute('href'));
    expect(typeof data.startDate).toBe('string');
    expect(typeof data.endDate).toBe('string');
    expect(data.location).toBeTruthy();
  });

  test("other pages don't claim to be an event", async ({ request }) => {
    for (const path of ['/', '/calendar', '/about']) {
      expect(await (await request.get(path)).text(), path).not.toContain('application/ld+json');
    }
  });

  test('the "sent for review" confirmation page is kept out of search results', async ({ request }) => {
    const html = await (await request.get('/submit/done')).text();
    expect(html).toContain('<meta name="robots" content="noindex">');
  });
});
