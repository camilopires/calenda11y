/** The numbers beside "Review queue" and "Reports" in the admin navigation. */
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { outstanding } from '../../src/lib/admin/outstanding.ts';
import { service } from './helpers.ts';

const db = service();
const tag = `outstanding${Date.now()}`;
let n = 0;

async function insertEvent(fields: Record<string, unknown>): Promise<string> {
  const { data, error } = await db
    .from('events')
    .insert({
      slug: `${tag}-${n++}`,
      title: tag,
      summary: 'Added for a test.',
      timezone: 'UTC',
      format: 'online',
      starts_at: '2030-01-10T10:00:00Z',
      ends_at: '2030-01-10T11:00:00Z',
      url: 'https://example.org/outstanding',
      organiser: 'Test Org',
      types: ['meetup'],
      ...fields,
    })
    .select('id')
    .single();
  if (error) throw error;
  return data.id as string;
}

/** How much the numbers go up by while `change` runs; other tests leave rows behind. */
async function added(change: () => Promise<unknown>) {
  const before = await outstanding();
  await change();
  const after = await outstanding();
  const known = { queue: expect.any(Number), reports: expect.any(Number) };
  expect(before).toEqual(known);
  expect(after).toEqual(known);
  return { queue: after.queue! - before.queue!, reports: after.reports! - before.reports! };
}

afterEach(() => vi.restoreAllMocks());
afterAll(async () => {
  await db.from('events').delete().eq('title', tag);
});

describe('outstanding items', () => {
  it.each([
    ['waiting for review', { status: 'pending' }],
    ['changed by its source', { status: 'approved', flags: ['changed'], pending_changes: { city: 'Porto' } }],
    ['waiting and changed, counted once', { status: 'pending', pending_changes: { city: 'Porto' } }],
    ['cancelled by its source', { status: 'approved', flags: ['missing_from_source', 'cancel_requested'] }],
  ])('count an event %s', async (_, fields) => {
    expect(await added(() => insertEvent(fields))).toEqual({ queue: 1, reports: 0 });
  });

  it.each([
    ['published', { status: 'approved' }],
    ['missing from its source', { status: 'approved', flags: ['missing_from_source'] }],
    ['already marked as cancelled', { status: 'cancelled', flags: ['cancel_requested'] }],
    ['rejected', { status: 'rejected' }],
  ])('leave out an event %s', async (_, fields) => {
    expect(await added(() => insertEvent(fields))).toEqual({ queue: 0, reports: 0 });
  });

  it('count open reports only', async () => {
    const event_id = await insertEvent({ status: 'approved' });
    const report = { event_id, reason: 'wrong_details' };
    const change = async () => {
      const { error } = await db.from('event_reports').insert([
        { ...report, resolved_at: null },
        { ...report, resolved_at: new Date().toISOString() },
      ]);
      if (error) throw error;
    };
    expect(await added(change)).toEqual({ queue: 0, reports: 1 });
  });

  it.each([
    ['it fails', () => new Response(null, { status: 500 })],
    ['the total is missing', () => new Response(null, { status: 200, headers: { 'content-range': '*/*' } })],
  ])('say a count is unknown, not zero, when %s, and still give the other', async (_, response) => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const realFetch = globalThis.fetch;
    vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) =>
      String(input instanceof Request ? input.url : input).includes('/event_reports')
        ? Promise.resolve(response())
        : realFetch(input, init),
    );
    const result = await outstanding();
    expect(result.reports).toBeNull();
    expect(result.queue).toEqual(expect.any(Number));
    expect(log).toHaveBeenCalledOnce();
  });
});
