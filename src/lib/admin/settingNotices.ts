/**
 * Emails every admin when a setting changes, so a change nobody expected is
 * noticed. Only for settings: an email for each thing done to an event would
 * be too many.
 */
import { randomUUID } from 'node:crypto';
import { db } from '../db.ts';
import { addressHash, queued, sendNow, type SendSummary } from '../email/outbox.ts';
import { settingChangedForAdmins, type SettingChange } from '../email/templates.ts';
import { unwrap } from '../result.ts';
import { adminEmails } from './admins.ts';
import type { Admin } from './auth.ts';

export interface NoticeDeps {
  admins?: () => Promise<string[]>;
  send?: (dedupePrefix: string) => Promise<SendSummary>;
}

/**
 * Call after the change is saved. Never throws, because the change stands
 * either way: false (logged) means at least one admin won't be told.
 */
export async function notifySettingChange(
  by: Admin,
  change: SettingChange,
  // Strict: an admin who can't be looked up would otherwise be left out quietly.
  { admins = () => adminEmails({ strict: true }), send = sendNow }: NoticeDeps = {},
): Promise<boolean> {
  const prefix = `settings:${randomUUID()}:`;
  try {
    const to = await admins();
    if (!to.length) throw new Error('there are no admins to email');
    const content = settingChangedForAdmins(change, by.email, new Date());
    unwrap(
      await db().rpc('enqueue_emails', {
        p_emails: to.map((a) => queued('admin_setting_changed', `${prefix}${addressHash(a)}`, a, content)),
      }),
      'supabase',
      'queuing setting notices',
    );
  } catch (error) {
    console.error('[settings] could not email admins about a change:', error);
    return false;
  }
  try {
    return (await send(prefix)).failed === 0;
  } catch (error) {
    // The emails stay queued and the scheduled sender retries them.
    console.error('[settings] sending emails now failed; they will be retried', error);
    return true;
  }
}
