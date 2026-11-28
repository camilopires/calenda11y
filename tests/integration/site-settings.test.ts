import { afterEach, describe, expect, it } from 'vitest';
import { rest, service, signedInUser } from './helpers.ts';

const reset = async () => {
  const { error } = await service()
    .from('site_settings')
    .update({ maintenance: false, maintenance_password_hash: null })
    .eq('id', true);
  if (error) throw error;
};

describe('site settings', () => {
  afterEach(reset);

  it('has exactly one row, which starts with maintenance off', async () => {
    const { data, error } = await service().from('site_settings').select('id,maintenance');
    expect(error).toBeNull();
    expect(data).toEqual([{ id: true, maintenance: false }]);
    expect((await service().from('site_settings').insert({ id: false })).error).not.toBeNull();
    expect((await service().from('site_settings').insert({ id: true })).error).not.toBeNull();
  });

  it('cannot be in maintenance without a password', async () => {
    const { error } = await service()
      .from('site_settings')
      .update({ maintenance: true, maintenance_password_hash: null })
      .eq('id', true);
    expect(error?.code).toBe('23514');
  });

  it('is hidden from anon and signed-in users', async () => {
    const { token } = await signedInUser();
    for (const auth of [{}, { token }]) {
      expect([401, 403, 404]).toContain((await rest('site_settings?select=*', auth)).status);
      const patch = await rest('site_settings?id=eq.true', {
        ...auth,
        method: 'PATCH',
        body: JSON.stringify({ maintenance: false }),
      });
      expect([401, 403, 404]).toContain(patch.status);
    }
  });
});
