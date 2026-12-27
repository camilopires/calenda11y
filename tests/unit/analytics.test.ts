import { describe, expect, it } from 'vitest';
import { countsVisits, withoutQuery } from '../../src/lib/analytics.ts';
import { securityHeaders } from '../../src/lib/security/headers.ts';

describe('countsVisits', () => {
  it.each(['/', '/events/wcag-22-in-practice', '/subscribe/manage', '/administration'])('counts %s', (path) => {
    expect(countsVisits(path)).toBe(true);
  });

  it.each(['/admin', '/admin/login', '/admin/events/1'])('leaves out %s', (path) => {
    expect(countsVisits(path)).toBe(false);
  });
});

describe('withoutQuery', () => {
  it.each([
    ['a private link token', 'https://calenda11y.org/subscribe/manage?token=secret'],
    ['a fragment', 'https://calenda11y.org/subscribe/manage#token=secret'],
    ['both', 'https://calenda11y.org/subscribe/manage?near=Leeds#results'],
    ['nothing', 'https://calenda11y.org/subscribe/manage'],
  ])('sends only the page address with %s', (_label, url) => {
    expect(withoutQuery({ type: 'pageview', url })).toEqual({
      type: 'pageview',
      url: 'https://calenda11y.org/subscribe/manage',
    });
  });

  it('throws on an address it cannot read, so nothing is sent', () => {
    expect(() => withoutQuery({ type: 'pageview', url: 'not a url?token=secret' })).toThrow();
  });
});

describe('Referrer-Policy', () => {
  it('never sends the query, even to our own analytics endpoint', () => {
    expect(securityHeaders(true)['Referrer-Policy']).toBe('strict-origin');
  });
});
