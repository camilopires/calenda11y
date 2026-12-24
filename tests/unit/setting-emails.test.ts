import { describe, expect, it } from 'vitest';
import { settingChangedForAdmins, type SettingChange } from '../../src/lib/email/templates.ts';

const at = new Date('2026-12-24T09:05:00Z');
const email = (change: SettingChange) => settingChangedForAdmins(change, 'ana@example.test', at);

describe('emails to admins about a changed setting', () => {
  it.each<[SettingChange, string, string, string]>([
    [
      { type: 'maintenance', on: true },
      'Maintenance mode is on',
      'ana@example.test turned maintenance mode on.',
      '/admin/settings',
    ],
    [
      { type: 'maintenance', on: false },
      'Maintenance mode is off',
      'ana@example.test turned maintenance mode off.',
      '/admin/settings',
    ],
    [
      { type: 'password' },
      'Maintenance password changed',
      'ana@example.test changed the maintenance password.',
      '/admin/settings',
    ],
    [
      { type: 'trusted', action: 'added', email: 'bot@example.test' },
      'Trusted email added',
      'ana@example.test added bot@example.test to the trusted emails.',
      '/admin/settings',
    ],
    [
      { type: 'trusted', action: 'removed', email: 'bot@example.test' },
      'Trusted email removed',
      'ana@example.test removed bot@example.test from the trusted emails.',
      '/admin/settings',
    ],
    [
      { type: 'source', action: 'added', id: 'x1', name: 'Feed' },
      'Import source added: Feed',
      'ana@example.test added the import source "Feed".',
      '/admin/sources/x1',
    ],
    [
      { type: 'source', action: 'changed', id: 'x1', name: 'Feed' },
      'Import source changed: Feed',
      'ana@example.test changed the import source "Feed".',
      '/admin/sources/x1',
    ],
    [
      { type: 'source', action: 'turned off', id: 'x1', name: 'Feed' },
      'Import source turned off: Feed',
      'ana@example.test turned off the import source "Feed".',
      '/admin/sources/x1',
    ],
  ])('%o', (change, subject, sentence, path) => {
    const e = email(change);
    expect(e.subject).toBe(subject);
    expect(e.text).toContain(sentence);
    expect(e.text).toContain(path);
    expect(e.text).toContain('24 December 2026');
    expect(e.text).toContain('09:05');
    expect(e.text).toContain("If you don't recognise this change");
  });
});
