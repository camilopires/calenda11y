import type { APIRoute } from 'astro';
import { FEED_CACHE } from '../lib/calendar/feeds';
import { countryCounts, sitemapEvents } from '../lib/events/query';
import { buildSitemap, sitemapEntries } from '../lib/seo/sitemap';

/**
 * URLs use the configured site, as the pages' canonical links do. A failed
 * read is an error, never an empty sitemap.
 */
export const GET: APIRoute = async ({ site }) => {
  if (!site) throw new Error('The site URL is not configured');
  const [events, countries] = await Promise.all([sitemapEvents(), countryCounts()]);
  return new Response(buildSitemap(sitemapEntries({ events, countries }), site), {
    headers: { 'Content-Type': 'application/xml; charset=utf-8', 'Cache-Control': FEED_CACHE },
  });
};
