/**
 * What we count with Vercel Web Analytics (src/components/Analytics.astro).
 * The privacy page describes this: change them together.
 */

/** Admin pages aren't counted: they're private, and only we use them. */
export function countsVisits(pathname: string): boolean {
  return pathname !== '/admin' && !pathname.startsWith('/admin/');
}

/**
 * Leaves only the page's own address. The rest can hold private link tokens
 * (?token=), or places and filters someone chose. Throws if the address can't
 * be read, which stops the visit being sent at all.
 */
export function withoutQuery<T extends { url: string }>(event: T): T {
  const { origin, pathname } = new URL(event.url);
  return { ...event, url: `${origin}${pathname}` };
}
