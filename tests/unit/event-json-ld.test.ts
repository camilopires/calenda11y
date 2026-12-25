import { describe, expect, it } from 'vitest';
import { eventJsonLd, jsonLdScript } from '../../src/lib/seo/eventJsonLd.ts';
import { makeEvent } from '../support/factories.ts';

const SITE = 'https://calenda11y.org';
const ld = (overrides: Parameters<typeof makeEvent>[0] = {}) => eventJsonLd(makeEvent(overrides), SITE);

describe('event structured data', () => {
  it('describes a timed, in-person event', () => {
    expect(ld()).toEqual({
      '@context': 'https://schema.org',
      '@type': 'Event',
      name: 'Lisbon Meetup',
      description: 'Short talks about inclusive design.',
      url: 'https://calenda11y.org/events/lisbon-meetup',
      inLanguage: 'en',
      startDate: '2026-12-01T18:30:00.000Z',
      endDate: '2026-12-01T20:30:00.000Z',
      eventStatus: 'https://schema.org/EventScheduled',
      eventAttendanceMode: 'https://schema.org/OfflineEventAttendanceMode',
      location: {
        '@type': 'Place',
        name: 'Rua das Flores 12',
        address: { '@type': 'PostalAddress', addressLocality: 'Lisbon', addressCountry: 'PT' },
        geo: { '@type': 'GeoCoordinates', latitude: 38.7223, longitude: -9.1393 },
      },
      organizer: { '@type': 'Organization', name: 'Inclusive Design Lisboa' },
      isAccessibleForFree: true,
    });
  });

  it('gives all-day events their first and last local day, not the exclusive end date', () => {
    const data = ld({
      all_day: true,
      starts_at: null,
      ends_at: null,
      start_date: '2026-12-31',
      end_date: '2027-01-02',
      local_start_date: '2026-12-31',
      local_end_date: '2027-01-01',
    });
    expect(data.startDate).toBe('2026-12-31');
    expect(data.endDate).toBe('2027-01-01');
  });

  it('puts online events at a virtual location on their own website', () => {
    const data = ld({ format: 'online', venue: null, city: null, country_code: null, lat: null, lng: null });
    expect(data.eventAttendanceMode).toBe('https://schema.org/OnlineEventAttendanceMode');
    expect(data.location).toEqual({ '@type': 'VirtualLocation', url: 'https://example.org/lisbon' });
  });

  it("doesn't invent a joining link for online events without a website", () => {
    const data = ld({ format: 'online', url: null, venue: null, city: null, country_code: null });
    expect(data.location).toEqual({ '@type': 'VirtualLocation' });
  });

  it('gives hybrid events both a place and a virtual location', () => {
    const data = ld({ format: 'hybrid' });
    expect(data.eventAttendanceMode).toBe('https://schema.org/MixedEventAttendanceMode');
    expect(data.location).toEqual([
      expect.objectContaining({ '@type': 'Place', name: 'Rua das Flores 12' }),
      { '@type': 'VirtualLocation', url: 'https://example.org/lisbon' },
    ]);
  });

  it('marks cancelled events as cancelled', () => {
    expect(ld({ status: 'cancelled' }).eventStatus).toBe('https://schema.org/EventCancelled');
  });

  it('leaves out what it doesn’t know rather than guessing', () => {
    const data = ld({ organiser: null, venue: null, lat: null, lng: null, price: 'paid' });
    expect(data).not.toHaveProperty('organizer');
    expect(data.isAccessibleForFree).toBe(false);
    expect(data).not.toHaveProperty('offers');
    expect(data.location).toEqual({
      '@type': 'Place',
      address: { '@type': 'PostalAddress', addressLocality: 'Lisbon', addressCountry: 'PT' },
    });
  });

  it('gives a place only the parts of the address it has', () => {
    expect(ld({ venue: null, city: null, lat: null, lng: null }).location).toEqual({
      '@type': 'Place',
      address: { '@type': 'PostalAddress', addressCountry: 'PT' },
    });
    expect(ld({ venue: null, city: null, country_code: null, lat: null, lng: null }).location).toEqual({
      '@type': 'Place',
    });
  });

  it('uses the language the event is written in', () => {
    expect(ld({ lang: 'pt-PT' }).inLanguage).toBe('pt-PT');
  });
});

describe('JSON-LD script text', () => {
  it("can't close the script element or start a comment, whatever the event says", () => {
    const text = jsonLdScript({ name: '</script><script>alert(1)</script> <!-- & \u2028\u2029' });
    expect(text).not.toMatch(/[<>&\u2028\u2029]/);
    expect(JSON.parse(text)).toEqual({ name: '</script><script>alert(1)</script> <!-- & \u2028\u2029' });
  });
});
