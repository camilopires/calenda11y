import { defineMiddleware } from 'astro:middleware';
import { DISPLAY_COOKIE, parseDisplay } from './lib/display.ts';
import { env } from './lib/env.ts';
import {
  MAINTENANCE_COOKIE,
  maintenanceState,
  passCookieValid,
  passCookieValue,
  PASS_DAYS,
  skipsMaintenance,
} from './lib/maintenance.ts';
import { checkCsrf } from './lib/security/csrf.ts';
import { securityHeaders, withHeaderOnlyCsp } from './lib/security/headers.ts';

export const onRequest = defineMiddleware(async (context, next) => {
  const config = env();
  const requestOrigin = new URL(context.request.url).origin;
  const allowedOrigins = [new URL(config.SITE_URL).origin, requestOrigin];

  const csrf = checkCsrf(context.request, allowedOrigins);
  if (!csrf.ok) {
    console.warn(`[csrf] blocked ${context.request.method} ${context.url.pathname}: ${csrf.reason}`);
    return new Response('This form was sent from another website, so it was blocked.', {
      status: 403,
      headers: { 'Content-Type': 'text/plain; charset=utf-8' },
    });
  }

  context.locals.display = parseDisplay(context.cookies.get(DISPLAY_COOKIE)?.value);

  let response: Response | undefined;
  if (!skipsMaintenance(context.url.pathname)) {
    const maintenance = await maintenanceState();
    if (maintenance.on) {
      const pass = context.cookies.get(MAINTENANCE_COOKIE)?.value;
      if (passCookieValid(pass, maintenance.hash!)) {
        // Renewed on every visit, so it never runs out mid-form.
        context.cookies.set(MAINTENANCE_COOKIE, passCookieValue(maintenance.hash!), {
          path: '/',
          httpOnly: true,
          sameSite: 'lax',
          secure: config.APP_ENV === 'production',
          maxAge: PASS_DAYS * 86_400,
        });
      } else {
        // Always shown with a GET, so a form sent to another page is never
        // processed, nor taken as a password attempt.
        const target = new URL('/maintenance', context.url);
        target.searchParams.set('next', context.url.pathname + context.url.search);
        if (context.request.method !== 'GET' && context.request.method !== 'HEAD') target.searchParams.set('sent', '1');
        response = await context.rewrite(new Request(target, { method: 'GET', headers: context.request.headers }));
      }
    }
  }
  response ??= await next();
  const isAdmin = context.url.pathname === '/admin' || context.url.pathname.startsWith('/admin/');
  const apply = (r: Response) => {
    for (const [name, value] of Object.entries(securityHeaders(config.APP_ENV === 'production'))) {
      if (!r.headers.has(name)) r.headers.set(name, value);
    }
    // Pages are rendered with each visitor's display settings (theme, text
    // size, spacing), so HTML must never be shared from a cache.
    if (!r.headers.has('Cache-Control') && (r.headers.get('Content-Type') ?? '').startsWith('text/html')) {
      r.headers.set('Cache-Control', 'private, no-cache');
    }
    if (isAdmin) {
      // Admin pages show private data: never cache or index them.
      r.headers.set('Cache-Control', 'private, no-store');
      r.headers.set('X-Robots-Tag', 'noindex, nofollow');
    }
    r.headers.set('Content-Security-Policy', withHeaderOnlyCsp(r.headers.get('Content-Security-Policy')));
  };
  try {
    apply(response);
  } catch {
    // Some responses (e.g. Response.redirect) have immutable headers.
    response = new Response(response.body, response);
    apply(response);
  }
  return response;
});
