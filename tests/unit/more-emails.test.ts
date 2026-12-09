import { describe, expect, it } from 'vitest';
import { reportReceived, reportResolved } from '../../src/lib/email/templates.ts';

const event = { title: 'Encontro A11y', slug: 'encontro-a11y', lang: 'pt' };

describe('emails to people who report a problem', () => {
  it('confirms the report, naming the event in its language and linking to it', () => {
    const e = reportReceived(event);
    expect(e.subject).toBe('We got your report about Encontro A11y');
    expect(e.html).toContain('<span lang="pt">Encontro A11y</span>');
    expect(e.text).toMatch(/\/events\/encontro-a11y\n/);
    expect(e.text).toContain('If you did not send this report, you can ignore this email.');
  });

  it('says when the report has been dealt with', () => {
    const e = reportResolved(event);
    expect(e.subject).toBe('We have dealt with your report about Encontro A11y');
    expect(e.text).toMatch(/\/events\/encontro-a11y\n/);
  });

  it('takes only the event, so nothing the reporter typed can reach the email', () => {
    expect(reportReceived.length).toBe(1);
    expect(reportResolved.length).toBe(1);
  });
});
