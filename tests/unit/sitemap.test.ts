import { describe, expect, it, vi } from 'vitest';
import { EVENT_TOPICS, TOPIC_SLUGS } from '../../src/lib/events/model.ts';
import { skipsMaintenance } from '../../src/lib/maintenance.ts';
import { buildRobots, buildSitemap, sitemapEntries, STATIC_PATHS } from '../../src/lib/seo/sitemap.ts';

const SITE = 'https://calenda11y.org';

describe('sitemap entries', () => {
  const entries = sitemapEntries({
    events: [{ slug: 'a11y-meetup-abc123', updated_at: '2027-01-02T03:04:05+00:00' }],
    countries: [
      { country_code: 'GB', upcoming: 3 },
      { country_code: 'FR', upcoming: 0 },
    ],
  });
  const paths = entries.map((e) => e.path);

  it('lists the fixed pages, every topic, countries with upcoming events and each event', () => {
    for (const p of STATIC_PATHS) expect(paths).toContain(p);
    for (const t of EVENT_TOPICS) expect(paths).toContain(`/topics/${TOPIC_SLUGS[t]}`);
    expect(paths).toContain('/countries/GB');
    expect(paths).toContain('/events/a11y-meetup-abc123');
  });

  it('leaves out countries with nothing upcoming, and private or settings pages', () => {
    expect(paths).not.toContain('/countries/FR');
    for (const p of ['/settings', '/admin', '/submit/done', '/subscribe/manage']) expect(paths).not.toContain(p);
  });

  it('gives events, and only events, a last-modified date', () => {
    expect(entries.find((e) => e.path === '/events/a11y-meetup-abc123')?.lastmod).toBe('2027-01-02T03:04:05.000Z');
    expect(entries.filter((e) => e.lastmod)).toHaveLength(1);
  });
});

describe('sitemap XML', () => {
  const xml = buildSitemap([{ path: '/' }, { path: '/topics/a&b<c', lastmod: '2027-01-02T03:04:05.000Z' }], SITE);

  it('uses the sitemap namespace and absolute URLs', () => {
    expect(xml.startsWith('<?xml version="1.0" encoding="UTF-8"?>\n')).toBe(true);
    expect(xml).toContain('<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">');
    expect(xml).toContain('<url><loc>https://calenda11y.org/</loc></url>');
  });

  it('escapes URLs and adds lastmod when given', () => {
    expect(xml).toContain(
      '<url><loc>https://calenda11y.org/topics/a&amp;b%3Cc</loc><lastmod>2027-01-02T03:04:05.000Z</lastmod></url>',
    );
    expect(xml).not.toMatch(/&(?!amp;|lt;|gt;|quot;|apos;)/);
  });
});

describe('robots.txt', () => {
  it('keeps crawlers out of admin and the API and points to the sitemap', () => {
    expect(buildRobots(SITE)).toBe(
      'User-agent: *\nDisallow: /admin\nDisallow: /api/\n\nSitemap: https://calenda11y.org/sitemap.xml\n',
    );
  });

  it('stays available during maintenance, unlike the sitemap', () => {
    expect(skipsMaintenance('/robots.txt')).toBe(true);
    expect(skipsMaintenance('/sitemap.xml')).toBe(false);
  });
});

describe('sitemap endpoint', () => {
  it('fails rather than serving an empty sitemap when the database read fails', async () => {
    vi.resetModules();
    vi.doMock('../../src/lib/events/query.ts', () => ({
      sitemapEvents: () => Promise.reject(new Error('database down')),
      countryCounts: () => Promise.resolve([]),
    }));
    const { GET } = await import('../../src/pages/sitemap.xml.ts');
    await expect(GET({ site: new URL(SITE) } as never)).rejects.toThrow('database down');
    vi.doUnmock('../../src/lib/events/query.ts');
  });
});
