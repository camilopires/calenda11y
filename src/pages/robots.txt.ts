import type { APIRoute } from 'astro';
import { FEED_CACHE } from '../lib/calendar/feeds';
import { buildRobots } from '../lib/seo/sitemap';

export const GET: APIRoute = ({ site }) => {
  if (!site) throw new Error('The site URL is not configured');
  return new Response(buildRobots(site), {
    headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': FEED_CACHE },
  });
};
