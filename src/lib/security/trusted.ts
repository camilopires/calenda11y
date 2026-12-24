/**
 * Email addresses admins trust (Admin → Settings). Events and reports sent
 * with one skip the rate limits and spam checks, for people and agents who
 * add a lot. Anyone can type any address, so this never replaces the review
 * every event gets.
 */
import type { SupabaseClient } from '@supabase/supabase-js';
import { db } from '../db.ts';

export const MAX_TRUSTED_EMAIL = 254;

/** Whether an address is trusted. If the list can't be read, it isn't, so the normal limits apply. */
export async function isTrusted(email: string, client: SupabaseClient = db()): Promise<boolean> {
  if (!email || email.length > MAX_TRUSTED_EMAIL) return false;
  try {
    const { data, error } = await client.from('trusted_emails').select('created_at').eq('email', email).maybeSingle();
    if (error) throw new Error(error.message);
    return data !== null;
  } catch (error) {
    console.error('[trusted] could not check the trusted emails; using the normal limits:', error);
    return false;
  }
}

/** The trusted addresses in alphabetical order, or "error" if the database failed (logged). */
export async function listTrusted(client: SupabaseClient = db()): Promise<string[] | 'error'> {
  try {
    const { data, error } = await client.from('trusted_emails').select('email').order('email');
    if (error) throw new Error(error.message);
    return (data as Array<{ email: string }>).map((r) => r.email);
  } catch (error) {
    console.error('[trusted] could not list the trusted emails:', error);
    return 'error';
  }
}

/** Trusts an address. "already" if it was trusted before, "error" if the database failed (logged). */
export async function addTrusted(
  email: string,
  adminId: string,
  client: SupabaseClient = db(),
): Promise<'added' | 'already' | 'error'> {
  try {
    const { data, error } = await client
      .from('trusted_emails')
      .upsert({ email, added_by: adminId }, { onConflict: 'email', ignoreDuplicates: true })
      .select('created_at');
    if (error) throw new Error(error.message);
    return data.length ? 'added' : 'already';
  } catch (error) {
    console.error('[trusted] could not add a trusted email:', error);
    return 'error';
  }
}

/** Stops trusting an address. "absent" if it wasn't trusted, "error" if the database failed (logged). */
export async function removeTrusted(
  email: string,
  client: SupabaseClient = db(),
): Promise<'removed' | 'absent' | 'error'> {
  try {
    const { data, error } = await client.from('trusted_emails').delete().eq('email', email).select('created_at');
    if (error) throw new Error(error.message);
    return data.length ? 'removed' : 'absent';
  } catch (error) {
    console.error('[trusted] could not remove a trusted email:', error);
    return 'error';
  }
}
