/** Admins are emailed when a setting changes. */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { notifySettingChange } from '../../src/lib/admin/settingNotices.ts';
import { addTrusted, removeTrusted } from '../../src/lib/security/trusted.ts';
import { service } from './helpers.ts';

const db = service();
const tag = `notices${Date.now()}`;
const admins = [`one-${tag}@example.test`, `two-${tag}@example.test`];
const ids: string[] = [];
const by = { userId: '', email: admins[0]! };

const mail = async () =>
  (await db.from('email_outbox').select('to_email,subject,status').like('to_email', `%${tag}%`)).data!;

beforeAll(async () => {
  for (const email of admins) {
    const { data, error } = await db.auth.admin.createUser({ email, email_confirm: true });
    if (error) throw error;
    ids.push(data.user.id);
    await db.from('admins').insert({ user_id: data.user.id });
  }
  by.userId = ids[0]!;
});

afterAll(async () => {
  await db.from('email_outbox').delete().like('to_email', `%${tag}%`);
  await db.from('trusted_emails').delete().like('email', `%${tag}%`);
  await db.from('admins').delete().in('user_id', ids);
  for (const id of ids) await db.auth.admin.deleteUser(id);
});

describe('notifySettingChange', () => {
  it('emails every admin, once for each change', async () => {
    const deps = { admins: async () => admins };
    expect(await notifySettingChange(by, { type: 'maintenance', on: true }, deps)).toBe(true);
    expect((await mail()).map((m) => m.to_email).sort()).toEqual([...admins].sort());
    expect((await mail()).every((m) => m.status === 'sent')).toBe(true);
    // The same change made again later is a new email.
    expect(await notifySettingChange(by, { type: 'maintenance', on: true }, deps)).toBe(true);
    expect(await mail()).toHaveLength(4);
  });

  it('finds the admins itself', async () => {
    await notifySettingChange(by, { type: 'password' });
    const got = (await mail()).filter((m) => m.subject === 'Maintenance password changed');
    expect(got.map((m) => m.to_email).sort()).toEqual([...admins].sort());
  });

  it("says when admins couldn't be emailed, without failing the change", async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const change = { type: 'password' } as const;
    expect(await notifySettingChange(by, change, { admins: async () => [] })).toBe(false);
    expect(
      await notifySettingChange(by, change, {
        admins: async () => {
          throw new Error('lookup failed');
        },
      }),
    ).toBe(false);
    // An address the provider refuses for good isn't retried, so that counts too.
    const refused = { sent: 0, retrying: 0, failed: 1, lost_lease: 0 };
    expect(await notifySettingChange(by, change, { admins: async () => [admins[1]!], send: async () => refused })).toBe(
      false,
    );
    // One that will be tried again is fine.
    const send = async () => {
      throw new Error('slow');
    };
    expect(await notifySettingChange(by, change, { admins: async () => [admins[1]!], send })).toBe(true);
    expect(log).toHaveBeenCalled();
    log.mockRestore();
  });
});

describe('changing the trusted emails', () => {
  it('says whether anything really changed', async () => {
    const email = `agent-${tag}@example.test`;
    expect(await addTrusted(email, by.userId)).toBe('added');
    expect(await addTrusted(email.toUpperCase(), by.userId)).toBe('already');
    expect(await removeTrusted(email)).toBe('removed');
    expect(await removeTrusted(email)).toBe('absent');
  });
});
