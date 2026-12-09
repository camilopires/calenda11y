import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { clock, sitemapEvents } from '../../src/lib/events/query.ts';
import { service } from './helpers.ts';

const db = service();
const TOKEN = `sitemaptoken${Date.now()}`;
// A year no other test uses, so only this file's events are near "now".
const NOW = new Date(Date.UTC(2093, 5, 15, 12));
const DAY = 86_400_000;
const at = (offsetDays: number) => new Date(NOW.getTime() + offsetDays * DAY).toISOString();

function timed(name: string, endOffsetDays: number, extra: Record<string, unknown> = {}) {
  return {
    slug: `${TOKEN}-${name}`,
    title: `${TOKEN} ${name}`,
    summary: 'Sitemap test.',
    timezone: 'UTC',
    format: 'online',
    status: 'approved',
    // Every row in one insert must have the same columns.
    all_day: false,
    start_date: null,
    end_date: null,
    starts_at: at(endOffsetDays - 0.1),
    ends_at: at(endOffsetDays),
    ...extra,
  };
}

beforeAll(async () => {
  const rows = [
    timed('upcoming', 10),
    // Ends at the same moment as 'upcoming', so chunk boundaries fall on a tie.
    timed('upcoming-twin', 10),
    timed('recent', -30),
    timed('old', -400),
    timed('just-in', -364.9),
    timed('cancelled', 10),
    timed('pending', 10, { status: 'pending' }),
    timed('rejected', 10, { status: 'rejected' }),
    {
      ...timed('allday', 0),
      all_day: true,
      starts_at: null,
      ends_at: null,
      start_date: '2093-06-20',
      end_date: '2093-06-22',
    },
  ];
  const { error } = await db.from('events').insert(rows);
  if (error) throw error;
  const cancel = await db.from('events').update({ status: 'cancelled' }).eq('slug', `${TOKEN}-cancelled`);
  if (cancel.error) throw cancel.error;
});

afterAll(async () => {
  await db.from('events').delete().like('slug', `${TOKEN}-%`);
});

const ours = (rows: Array<{ slug: string }>) =>
  rows
    .map((r) => r.slug)
    .filter((s) => s.startsWith(TOKEN))
    .map((s) => s.slice(TOKEN.length + 1))
    .sort();

describe('events in the sitemap', () => {
  it('lists published events that are upcoming or ended in the last year, including all-day ones', async () => {
    const rows = await sitemapEvents({ clock: clock(NOW) });
    expect(ours(rows)).toEqual(['allday', 'just-in', 'recent', 'upcoming', 'upcoming-twin']);
    for (const r of rows) expect(Number.isNaN(Date.parse(r.updated_at))).toBe(false);
  });

  it('reads in chunks without repeats or gaps, including exact multiples and equal end times', async () => {
    // Five of our events match; a chunk of 5 lands exactly on the end.
    for (const chunk of [1, 2, 3, 4, 5]) {
      const rows = await sitemapEvents({ clock: clock(NOW), chunk });
      expect(ours(rows)).toEqual(['allday', 'just-in', 'recent', 'upcoming', 'upcoming-twin']);
    }
  });

  it('allows exactly the maximum, and throws when there are more', async () => {
    const all = await sitemapEvents({ clock: clock(NOW) });
    await expect(sitemapEvents({ clock: clock(NOW), chunk: 2, max: all.length })).resolves.toHaveLength(all.length);
    await expect(sitemapEvents({ clock: clock(NOW), chunk: 2, max: all.length - 1 })).rejects.toThrow(/more than/i);
  });
});
