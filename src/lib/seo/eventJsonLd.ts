/**
 * schema.org Event data for an event page, so search engines can show it as
 * an event (https://developers.google.com/search/docs/appearance/structured-data/event).
 * Only what we know goes in: no guessed prices, images or joining links.
 */
import type { PublicEvent } from '../events/model.ts';

type Json = Record<string, unknown>;

const ATTENDANCE_MODE: Record<PublicEvent['format'], string> = {
  in_person: 'https://schema.org/OfflineEventAttendanceMode',
  online: 'https://schema.org/OnlineEventAttendanceMode',
  hybrid: 'https://schema.org/MixedEventAttendanceMode',
};

function place(e: PublicEvent): Json {
  const address: Json = {
    ...(e.city && { addressLocality: e.city }),
    ...(e.country_code && { addressCountry: e.country_code }),
  };
  return {
    '@type': 'Place',
    // The venue only: Google asks not to use the city or the event's title.
    ...(e.venue && { name: e.venue }),
    ...(Object.keys(address).length > 0 && { address: { '@type': 'PostalAddress', ...address } }),
    ...(e.lat !== null && e.lng !== null && { geo: { '@type': 'GeoCoordinates', latitude: e.lat, longitude: e.lng } }),
  };
}

/** The event's own website is the nearest thing we have to a joining link. */
const virtualLocation = (e: PublicEvent): Json => ({ '@type': 'VirtualLocation', ...(e.url && { url: e.url }) });

function location(e: PublicEvent): Json | Json[] {
  if (e.format === 'online') return virtualLocation(e);
  if (e.format === 'hybrid') return [place(e), virtualLocation(e)];
  return place(e);
}

export function eventJsonLd(e: PublicEvent, siteUrl: string | URL): Json {
  return {
    '@context': 'https://schema.org',
    '@type': 'Event',
    name: e.title,
    description: e.summary,
    url: new URL(`/events/${e.slug}`, siteUrl).href,
    inLanguage: e.lang,
    // All-day events use their first and last local day (end_date is the
    // exclusive day after); timed ones use the exact instants.
    startDate: e.all_day ? e.local_start_date : e.start_instant,
    endDate: e.all_day ? e.local_end_date : e.end_instant,
    eventStatus: e.status === 'cancelled' ? 'https://schema.org/EventCancelled' : 'https://schema.org/EventScheduled',
    eventAttendanceMode: ATTENDANCE_MODE[e.format],
    location: location(e),
    ...(e.organiser && { organizer: { '@type': 'Organization', name: e.organiser } }),
    isAccessibleForFree: e.price === 'free',
  };
}

/**
 * JSON for a <script type="application/ld+json"> element. Characters that
 * could end the element or start a comment are written as escapes, which JSON
 * reads back unchanged, so event text can't break out of the script.
 */
export function jsonLdScript(data: unknown): string {
  return JSON.stringify(data).replace(
    /[<>&\u2028\u2029]/g,
    (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`,
  );
}
