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

import { eventCancelled, eventRepublished, eventUnpublished, eventUpdated } from '../../src/lib/email/templates.ts';

describe('emails to the person who added an event', () => {
  it('says when it is marked as cancelled', () => {
    const e = eventCancelled(event);
    expect(e.subject).toBe('Your event is marked as cancelled: Encontro A11y');
    expect(e.text).toMatch(/\/events\/encontro-a11y\n/);
  });

  it('says when it is taken off the site, without blaming them', () => {
    const e = eventUnpublished(event);
    expect(e.subject).toBe('Your event is no longer on calenda11y: Encontro A11y');
    expect(e.text).toContain('while we check some details');
    expect(e.text).not.toMatch(/\/events\/encontro-a11y/);
  });

  it('says when it is published again', () => {
    const e = eventRepublished(event);
    expect(e.subject).toBe('Your event is published again: Encontro A11y');
    expect(e.text).toMatch(/\/events\/encontro-a11y\n/);
  });

  it('lists what an admin changed', () => {
    const e = eventUpdated(event, ['When', 'Where']);
    expect(e.subject).toBe('We updated your event: Encontro A11y');
    expect(e.text).toContain('We changed: When, Where.');
    expect(e.html).toContain('<span lang="pt">Encontro A11y</span>');
  });

  it("says it changed without a list when we can't tell what changed", () => {
    const e = eventUpdated(event, null);
    expect(e.text).toContain('We changed some of its details.');
  });
});

import {
  correctionApproved,
  correctionDeclined,
  correctionPartlyApproved,
  reportForAdmins,
} from '../../src/lib/email/templates.ts';

describe('emails about suggested corrections', () => {
  it('tells the person what changed, linking to the event', () => {
    const e = correctionApproved(event, ['When', 'Where']);
    expect(e.subject).toBe('Your correction is live: Encontro A11y');
    expect(e.html).toContain('<span lang="pt">Encontro A11y</span>');
    expect(e.text).toContain('We changed: When, Where.');
    expect(e.text).toMatch(/\/events\/encontro-a11y\n/);
  });

  it('says when only part of it was used', () => {
    const e = correctionPartlyApproved(event, ['When']);
    expect(e.subject).toBe('We used part of your correction: Encontro A11y');
    expect(e.text).toContain('We changed: When. We left the rest as it was.');
  });

  it('says when it was not made, with the reason if there is one', () => {
    expect(correctionDeclined(event, 'The date is right.').text).toMatch(/for this reason:\s+The date is right\./);
    const e = correctionDeclined(event, null);
    expect(e.text).toContain('We checked it and did not change the event.');
    expect(e.text).not.toContain('reason');
  });

  it('links admins straight to a correction, naming what it corrects', () => {
    const e = reportForAdmins({ ...event, id: 'e1' }, 'Some details are wrong', null, { id: 'r1', sections: ['When'] });
    expect(e.subject).toBe('Correction suggested: Encontro A11y');
    expect(e.text).toContain('They corrected: When.');
    expect(e.text).toMatch(/\/admin\/reports\/r1\n/);
    const plain = reportForAdmins({ ...event, id: 'e1' }, 'Spam', 'Look');
    expect(plain.subject).toBe('Problem reported: Encontro A11y');
    expect(plain.text).toMatch(/\/admin\/reports\n/);
  });
});
