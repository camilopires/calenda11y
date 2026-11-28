/** Reading and saving the one row of site settings (Admin → Settings). */
import type { SupabaseClient } from '@supabase/supabase-js';
import { db } from '../db.ts';
import { maintenanceState } from '../maintenance.ts';

export interface SiteSettings {
  maintenance: boolean;
  hasPassword: boolean;
}

export type SettingsChanges = { maintenance: boolean } | { maintenance_password_hash: string };

/** The settings, "missing" if the row isn't there, or "error" if the database failed (logged). */
export async function readSiteSettings(client: SupabaseClient = db()): Promise<SiteSettings | 'missing' | 'error'> {
  try {
    const { data, error } = await client
      .from('site_settings')
      .select('maintenance,maintenance_password_hash')
      .eq('id', true)
      .maybeSingle();
    if (error) throw new Error(error.message);
    if (!data) return 'missing';
    const row = data as { maintenance: boolean; maintenance_password_hash: string | null };
    return { maintenance: row.maintenance, hasPassword: row.maintenance_password_hash !== null };
  } catch (error) {
    console.error('[settings] could not read the site settings:', error);
    return 'error';
  }
}

/**
 * Saves a change, recording who made it and when. "missing" if no row was
 * changed, "error" if the database failed (logged).
 */
export async function saveSiteSettings(
  changes: SettingsChanges,
  adminId: string,
  client: SupabaseClient = db(),
): Promise<'saved' | 'missing' | 'error'> {
  try {
    const { data, error } = await client
      .from('site_settings')
      .update({ ...changes, updated_by: adminId, updated_at: new Date().toISOString() })
      .eq('id', true)
      .select('id');
    if (error) throw new Error(error.message);
    return (data ?? []).length === 1 ? 'saved' : 'missing';
  } catch (error) {
    console.error('[settings] could not save the site settings:', error);
    return 'error';
  } finally {
    // This server instance sees the change at once; others within seconds.
    maintenanceState.clear();
  }
}
