/**
 * The "Applied filters" tags above the results: one per filter in use, each a
 * link to the same page without it. Links are made from the page's own query
 * string, so anything not yet valid (a date being fixed, a place still to be
 * looked up) and anything that isn't a filter (the calendar's month, past
 * events) stays as it was.
 */
import {
  ACCESS_LABELS,
  FORMAT_LABELS,
  PRICE_LABELS,
  TOPIC_LABELS,
  TYPE_LABELS,
  countryName,
  topicFromSlug,
} from './model.ts';
import { formatLongDate, formatMonthYear } from './dates.ts';
import { ONLINE, withinWords, type Filters } from './predicates.ts';

export interface AppliedFilter {
  /** What the filter is, e.g. "Online". */
  label: string;
  /** The same page without this filter, on its first page. */
  href: string;
}

/** The parameters that hold a place: removing the place removes them all. */
const PLACE_KEYS = ['near', 'near_from', 'at', 'u', 'within', 'online'];
const RANGE_LABELS: Record<string, string> = {
  'this-month': 'The rest of this month',
  '3-months': 'The next 3 months',
};

export function appliedFilters(filters: Filters, url: URL): AppliedFilter[] {
  const tags: AppliedFilter[] = [];
  const add = (label: string, remove: (p: URLSearchParams) => void) => {
    const p = new URLSearchParams(url.searchParams);
    remove(p);
    p.delete('page');
    const qs = p.toString();
    tags.push({ label, href: qs ? `${url.pathname}?${qs}` : url.pathname });
  };
  const without = (key: string, keep: (value: string) => boolean) => (p: URLSearchParams) => {
    const kept = p.getAll(key).filter(keep);
    p.delete(key);
    for (const v of kept) p.append(key, v);
  };
  // Removing the last chosen date goes back to any date: chosen dates win over
  // the "When" list, so a choice left there ("next 3 months") would come back.
  const withoutDate = (key: 'from' | 'to') => (p: URLSearchParams) => {
    p.delete(key);
    if (!p.get('from') && !p.get('to')) ['from', 'to', 'range'].forEach((k) => p.delete(k));
  };

  if (filters.q) add(`Search: “${filters.q}”`, (p) => p.delete('q'));
  if (filters.country)
    add(filters.country === ONLINE ? 'Online, from anywhere' : countryName(filters.country), (p) =>
      p.delete('country'),
    );
  if (filters.range === 'month' && filters.month) {
    add(formatMonthYear(filters.month), (p) => ['range', 'from', 'to'].forEach((k) => p.delete(k)));
  } else if (filters.range === 'custom') {
    if (filters.from) add(`From ${formatLongDate(filters.from)}`, withoutDate('from'));
    if (filters.to) add(`To ${formatLongDate(filters.to)}`, withoutDate('to'));
  } else if (RANGE_LABELS[filters.range]) {
    add(RANGE_LABELS[filters.range]!, (p) => p.delete('range'));
  }
  if (filters.price) add(PRICE_LABELS[filters.price], (p) => p.delete('price'));
  if (filters.near) {
    const words = withinWords(filters.near);
    add(words.charAt(0).toUpperCase() + words.slice(1), (p) => PLACE_KEYS.forEach((k) => p.delete(k)));
  }
  for (const f of filters.formats)
    add(
      FORMAT_LABELS[f],
      without('format', (v) => v !== f),
    );
  for (const t of filters.types)
    add(
      TYPE_LABELS[t],
      without('type', (v) => v !== t),
    );
  if (filters.cfp) add('Open for speakers', (p) => p.delete('cfp'));
  for (const t of filters.topics)
    add(
      TOPIC_LABELS[t],
      without('topic', (v) => topicFromSlug(v) !== t),
    );
  for (const a of filters.access)
    add(
      ACCESS_LABELS[a],
      without('access', (v) => v !== a),
    );
  return tags;
}
