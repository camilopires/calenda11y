import { describe, expect, it } from 'vitest';
import { decide, REMIND_AFTER_HOURS } from '../../src/lib/admin/problemAlerts.ts';
import { problemsForAdmins } from '../../src/lib/email/templates.ts';

const NOW = new Date('2031-01-10T12:00:00Z');
const hoursAgo = (h: number) => new Date(NOW.getTime() - h * 3_600_000).toISOString();
const problem = (key: string) => ({ key, message: `${key} is broken.`, href: '/admin/jobs', linkText: 'See jobs' });

describe('decide', () => {
  it('emails a new problem, listing every current one and marking which are new', () => {
    const d = decide([problem('a'), problem('b')], [{ key: 'a', last_emailed_at: hoursAgo(1) }], NOW, 1);
    expect(d.email?.map((p) => [p.key, p.isNew])).toEqual([
      ['a', false],
      ['b', true],
    ]);
    expect(d.seen).toEqual(['a', 'b']);
    expect(d.emailed).toEqual(['a', 'b']);
    expect(d.removed).toEqual([]);
  });

  it('stays quiet about a problem already emailed today', () => {
    const d = decide([problem('a')], [{ key: 'a', last_emailed_at: hoursAgo(REMIND_AFTER_HOURS - 1) }], NOW, 1);
    expect(d.email).toBeNull();
    expect(d.emailed).toEqual([]);
  });

  it('reminds once a day while a problem lasts', () => {
    const d = decide([problem('a')], [{ key: 'a', last_emailed_at: hoursAgo(REMIND_AFTER_HOURS) }], NOW, 1);
    expect(d.email?.map((p) => [p.key, p.isNew])).toEqual([['a', false]]);
  });

  it('forgets a problem once it has gone, without an email', () => {
    const d = decide([], [{ key: 'a', last_emailed_at: hoursAgo(1) }], NOW, 1);
    expect(d.email).toBeNull();
    expect(d.removed).toEqual(['a']);
  });

  it("forgets nothing while a check can't run, since it may be hiding a problem, and emails about that", () => {
    const d = decide([problem('health-check-failed')], [{ key: 'a', last_emailed_at: hoursAgo(1) }], NOW, 1);
    expect(d.removed).toEqual([]);
    expect(d.email?.map((p) => p.key)).toEqual(['health-check-failed']);
  });

  it('lists a problem once, however many checks report it', () => {
    const d = decide([problem('health-check-failed'), problem('health-check-failed')], [], NOW, 1);
    expect(d.email).toHaveLength(1);
    expect(d.seen).toEqual(['health-check-failed']);
  });

  it('keeps a problem new until an email about it can be sent', () => {
    const d = decide([problem('a')], [], NOW, 0);
    expect(d.email).toBeNull();
    expect(d.seen).toEqual(['a']);
    expect(d.emailed).toEqual([]);
    const later = decide([problem('a')], [{ key: 'a', last_emailed_at: null }], NOW, 1);
    expect(later.email?.map((p) => p.isNew)).toEqual([true]);
  });
});

describe('problemsForAdmins', () => {
  it('counts the problems and links to where each is fixed', () => {
    const e = problemsForAdmins([
      { ...problem('a'), isNew: true },
      { ...problem('b'), isNew: false },
    ]);
    expect(e.subject).toBe('calenda11y: 2 problems need attention');
    expect(e.text).toContain('- a is broken.\n  New\n');
    expect(e.text).toContain('- b is broken.\n  Still happening\n');
    expect(e.text).toMatch(/\/admin\/jobs\n/);
  });

  it('says one problem needs, not need', () => {
    expect(problemsForAdmins([{ ...problem('a'), isNew: true }]).subject).toBe('calenda11y: 1 problem needs attention');
  });
});
