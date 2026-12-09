/**
 * The sitemap and robots.txt: which pages search engines are pointed at.
 * Pure functions; the endpoints read the data (src/pages/sitemap.xml.ts).
 */
import { EVENT_TOPICS, TOPIC_SLUGS } from '../events/model.ts';
import type { CountryCount } from '../events/query.ts';

/**
 * Public pages worth finding in a search. Settings, sign-in, manage, report
 * and confirmation pages are left out on purpose.
 */
export const STATIC_PATHS = [
  '/',
  '/calendar',
  '/topics',
  '/submit',
  '/subscribe',
  '/subscribe/email',
  '/sponsor',
  '/about',
  '/accessibility',
  '/privacy',
  '/glossary',
] as const;

export interface SitemapEntry {
  path: string;
  /** ISO 8601. */
  lastmod?: string;
}

export interface SitemapEvent {
  slug: string;
  updated_at: string;
}

export function sitemapEntries({
  events,
  countries,
}: {
  events: SitemapEvent[];
  countries: CountryCount[];
}): SitemapEntry[] {
  return [
    ...STATIC_PATHS.map((path) => ({ path })),
    ...EVENT_TOPICS.map((t) => ({ path: `/topics/${TOPIC_SLUGS[t]}` })),
    ...countries.filter((c) => c.upcoming > 0).map((c) => ({ path: `/countries/${c.country_code}` })),
    ...events.map((e) => ({ path: `/events/${e.slug}`, lastmod: new Date(e.updated_at).toISOString() })),
  ];
}

const escapeXml = (s: string) =>
  s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' })[c]!);

export function buildSitemap(entries: SitemapEntry[], siteUrl: string | URL): string {
  const urls = entries.map((e) => {
    const loc = `<loc>${escapeXml(new URL(e.path, siteUrl).href)}</loc>`;
    return `<url>${loc}${e.lastmod ? `<lastmod>${escapeXml(e.lastmod)}</lastmod>` : ''}</url>`;
  });
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">',
    ...urls,
    '</urlset>',
    '',
  ].join('\n');
}

export function buildRobots(siteUrl: string | URL): string {
  return [
    'User-agent: *',
    'Disallow: /admin',
    'Disallow: /api/',
    '',
    `Sitemap: ${new URL('/sitemap.xml', siteUrl).href}`,
    '',
  ].join('\n');
}
