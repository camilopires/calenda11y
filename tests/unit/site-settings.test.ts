import type { SupabaseClient } from '@supabase/supabase-js';
import { describe, expect, it, vi } from 'vitest';
import { readSiteSettings, saveSiteSettings } from '../../src/lib/admin/settings.ts';

type Result = { data: unknown; error: { message: string } | null };

/** Just enough of a Supabase client for these two queries. */
function fakeClient(read: Result | Error, write: Result | Error = { data: [{ id: true }], error: null }) {
  const answer = (r: Result | Error) => (r instanceof Error ? Promise.reject(r) : Promise.resolve(r));
  const updates: unknown[] = [];
  const client = {
    from: () => ({
      select: () => ({ eq: () => ({ maybeSingle: () => answer(read) }) }),
      update: (changes: unknown) => {
        updates.push(changes);
        return { eq: () => ({ select: () => answer(write) }) };
      },
    }),
  } as unknown as SupabaseClient;
  return { client, updates };
}

describe('reading the site settings', () => {
  it('says whether maintenance is on and a password is set, never the hash', async () => {
    const { client } = fakeClient({ data: { maintenance: true, maintenance_password_hash: 'scrypt$x' }, error: null });
    expect(await readSiteSettings(client)).toEqual({ maintenance: true, hasPassword: true });
  });

  it('is "missing" without the row, and "error" when the database fails', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(await readSiteSettings(fakeClient({ data: null, error: null }).client)).toBe('missing');
    expect(await readSiteSettings(fakeClient({ data: null, error: { message: 'down' } }).client)).toBe('error');
    expect(await readSiteSettings(fakeClient(new Error('network')).client)).toBe('error');
    expect(error).toHaveBeenCalledTimes(2);
    error.mockRestore();
  });
});

describe('saving the site settings', () => {
  const ok = { data: { maintenance: false, maintenance_password_hash: null }, error: null };

  it('records who changed it and when', async () => {
    const { client, updates } = fakeClient(ok);
    expect(await saveSiteSettings({ maintenance: true }, 'admin-1', client)).toBe('saved');
    expect(updates).toEqual([{ maintenance: true, updated_by: 'admin-1', updated_at: expect.any(String) }]);
  });

  it('is "missing" when no row changed, and "error" when the database fails', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(await saveSiteSettings({ maintenance: false }, 'a', fakeClient(ok, { data: [], error: null }).client)).toBe(
      'missing',
    );
    expect(
      await saveSiteSettings(
        { maintenance: false },
        'a',
        fakeClient(ok, { data: null, error: { message: 'x' } }).client,
      ),
    ).toBe('error');
    expect(await saveSiteSettings({ maintenance: false }, 'a', fakeClient(ok, new Error('network')).client)).toBe(
      'error',
    );
    expect(error).toHaveBeenCalledTimes(2);
    error.mockRestore();
  });
});
