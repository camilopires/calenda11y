/** Transactional emails. Each returns subject, HTML and plain text. */
import { env } from '../env.ts';
import { describeWhen } from '../events/dates.ts';
import { formatPounds } from '../sponsors/tiers.ts';
import { zoneNote } from '../text/abbr.ts';
import { renderEmail, type Block, type EmailContent, type Inline } from './render.ts';

const site = () => env().SITE_URL;
const url = (path: string) => new URL(path, site()).href;

interface EventLike {
  title: string;
  slug: string;
  all_day: boolean;
  starts_at: string | null;
  ends_at: string | null;
  local_start_date: string;
  local_end_date: string;
  timezone: string;
  /** The language the event is written in. */
  lang?: string | null;
}

/** An event's title, marked with its language, for quoting in an English sentence. */
const titleOf = (e: { title: string; lang?: string | null }): Inline => ({ text: e.title, lang: e.lang });

const whenText = (e: EventLike) => {
  const w = describeWhen(e);
  return `${w.date}, ${w.time}`;
};

/** A closing paragraph expanding UTC or GMT, if any of these times use them (WCAG 3.1.4). */
const zoneBlocks = (times: string[]): Block[] => {
  const note = zoneNote(times);
  return note ? [{ type: 'p', text: note }] : [];
};

export function submissionReceived(e: EventLike): EmailContent {
  return renderEmail(`We've got your event: ${e.title}`, 'Thanks, we have your event', [
    { type: 'p', text: ['You added "', titleOf(e), `" (${whenText(e)}) to calenda11y.`] },
    ...zoneBlocks([whenText(e)]),
    {
      type: 'p',
      text: 'A person will check it, usually within 2 working days. We will email you when it is published, or if there is a problem.',
    },
    { type: 'p', text: 'If you did not add this event, you can ignore this email.' },
  ]);
}

export function newSubmissionForAdmins(e: EventLike & { id: string }, flags: string[]): EmailContent {
  return renderEmail(`New event to check: ${e.title}`, 'A new event is waiting for review', [
    { type: 'p', text: ['"', titleOf(e), `", ${whenText(e)}.`] },
    ...zoneBlocks([whenText(e)]),
    ...(flags.length ? [{ type: 'p' as const, text: `Flags: ${flags.join(', ')}.` }] : []),
    { type: 'link', text: 'Review the event', href: url(`/admin/events/${e.id}`) },
  ]);
}

export interface ImportReviewWork {
  created: Array<EventLike & { id: string }>;
  changed: Array<EventLike & { id: string }>;
  cancelled: Array<EventLike & { id: string }>;
  /** Published events the source no longer lists. */
  missing: Array<EventLike & { id: string }>;
}

/** Titles listed per section; the rest are counted. */
export const IMPORT_SUMMARY_LIST_LIMIT = 50;

/** One email for everything an import run left in the review queue. */
export function importSummaryForAdmins(sourceName: string, work: ImportReviewWork): EmailContent {
  const total = work.created.length + work.changed.length + work.cancelled.length + work.missing.length;
  const sections: Array<[string, Array<EventLike & { id: string }>, string?]> = [
    ['New', work.created],
    ['Changed, waiting for review', work.changed],
    ['Cancelled by the source', work.cancelled],
    [
      'No longer listed by the source',
      work.missing,
      'These may have been cancelled or moved. They are still on the calendar until you change them.',
    ],
  ];
  const shown = sections.flatMap(([, events]) => events.slice(0, IMPORT_SUMMARY_LIST_LIMIT));
  const blocks: Block[] = [
    { type: 'p', text: `An import from ${sourceName} left ${total === 1 ? '1 event' : `${total} events`} to check.` },
  ];
  for (const [heading, events, note] of sections) {
    if (!events.length) continue;
    blocks.push({ type: 'h2', text: `${heading} (${events.length})` });
    if (note) blocks.push({ type: 'p', text: note });
    blocks.push({
      type: 'list',
      items: events.slice(0, IMPORT_SUMMARY_LIST_LIMIT).map((e) => ({
        text: e.title,
        href: url(`/admin/events/${e.id}`),
        detail: whenText(e),
        lang: e.lang,
      })),
    });
    const more = events.length - IMPORT_SUMMARY_LIST_LIMIT;
    if (more > 0) blocks.push({ type: 'p', text: `And ${more} more.` });
  }
  blocks.push(...zoneBlocks(shown.map(whenText)));
  blocks.push({ type: 'link', text: 'Open the review queue', href: url('/admin') });
  return renderEmail(
    `Imports: ${total === 1 ? '1 event' : `${total} events`} to check from ${sourceName}`,
    'Imported events are waiting for review',
    blocks,
  );
}

export function eventApproved(e: EventLike): EmailContent {
  return renderEmail(`Your event is published: ${e.title}`, 'Your event is published', [
    { type: 'p', text: ['"', titleOf(e), '" is now on calenda11y.'] },
    { type: 'link', text: 'See your event', href: url(`/events/${e.slug}`) },
    { type: 'p', text: 'If any details change, reply to this email or use "Report a problem" on the event page.' },
  ]);
}

export function eventRejected(e: EventLike, reason: string): EmailContent {
  return renderEmail(`Your event was not published: ${e.title}`, 'We did not publish your event', [
    { type: 'p', text: ['We checked "', titleOf(e), '" and did not publish it, for this reason:'] },
    { type: 'p', text: reason },
    { type: 'p', text: 'If you can fix this, you are welcome to add the event again.' },
    { type: 'link', text: 'Add an event', href: url('/submit') },
  ]);
}

/** The event as the person who added it knows it. */
interface TheirEvent {
  title: string;
  slug: string;
  lang?: string | null;
}

export function eventCancelled(e: TheirEvent): EmailContent {
  return renderEmail(`Your event is marked as cancelled: ${e.title}`, 'Your event is marked as cancelled', [
    {
      type: 'p',
      text: ['We have marked "', titleOf(e), '" as cancelled. It stays on calenda11y with a label saying so.'],
    },
    { type: 'link', text: 'See your event', href: url(`/events/${e.slug}`) },
    { type: 'p', text: 'If it is not cancelled, reply to this email and we will put it right.' },
  ]);
}

export function eventUnpublished(e: TheirEvent): EmailContent {
  return renderEmail(`Your event is no longer on calenda11y: ${e.title}`, 'Your event is off the calendar for now', [
    { type: 'p', text: ['We have taken "', titleOf(e), '" off the calendar while we check some details.'] },
    { type: 'p', text: 'We will email you if we publish it again. You can also reply to this email.' },
  ]);
}

export function eventRepublished(e: TheirEvent): EmailContent {
  return renderEmail(`Your event is published again: ${e.title}`, 'Your event is published again', [
    { type: 'p', text: ['"', titleOf(e), '" is back on calenda11y.'] },
    { type: 'link', text: 'See your event', href: url(`/events/${e.slug}`) },
  ]);
}

/** An admin's edit. `sections` names the parts of the form that changed, or null if we can't tell. */
export function eventUpdated(e: TheirEvent, sections: string[] | null): EmailContent {
  return renderEmail(`We updated your event: ${e.title}`, 'We updated your event', [
    { type: 'p', text: ['We made some changes to "', titleOf(e), '".'] },
    {
      type: 'p',
      text: sections?.length ? `We changed: ${sections.join(', ')}.` : 'We changed some of its details.',
    },
    { type: 'link', text: 'See your event', href: url(`/events/${e.slug}`) },
    { type: 'p', text: 'If anything is wrong, reply to this email.' },
  ]);
}

export function reportForAdmins(
  e: { id: string; title: string; lang?: string | null },
  reason: string,
  details: string | null,
  /** The report's id and the sections it corrects, if it suggests corrections. */
  correction: { id: string; sections: string[] } | null = null,
): EmailContent {
  return renderEmail(
    `${correction ? 'Correction suggested' : 'Problem reported'}: ${e.title}`,
    correction ? 'Someone suggested a correction to an event' : 'Someone reported a problem with an event',
    [
      { type: 'p', text: ['Event: "', titleOf(e), '".'] },
      { type: 'p', text: `Reason: ${reason}.` },
      ...(correction ? [{ type: 'p' as const, text: `They corrected: ${correction.sections.join(', ')}.` }] : []),
      ...(details ? [{ type: 'p' as const, text: `Details: ${details}` }] : []),
      correction
        ? { type: 'link', text: 'Review the correction', href: url(`/admin/reports/${correction.id}`) }
        : { type: 'link', text: 'See open reports', href: url('/admin/reports') },
    ],
  );
}

/** An event as the person who reported a problem with it saw it. */
interface ReportedEvent {
  title: string;
  slug: string;
  lang?: string | null;
}

/**
 * The receipt for a report. It names only the event: the address isn't
 * verified, so nothing the reporter typed is repeated back.
 */
export function reportReceived(e: ReportedEvent): EmailContent {
  return renderEmail(`We got your report about ${e.title}`, 'Thanks, we got your report', [
    { type: 'p', text: ['You told us about a problem with "', titleOf(e), '". A person will check it.'] },
    { type: 'p', text: 'We will email you again when we have dealt with it.' },
    { type: 'link', text: 'See the event', href: url(`/events/${e.slug}`) },
    { type: 'p', text: 'If you did not send this report, you can ignore this email.' },
  ]);
}

export function reportResolved(e: ReportedEvent): EmailContent {
  return renderEmail(`We have dealt with your report about ${e.title}`, 'We have dealt with your report', [
    {
      type: 'p',
      text: ['Thank you for telling us about a problem with "', titleOf(e), '". We have now dealt with it.'],
    },
    { type: 'link', text: 'See the event', href: url(`/events/${e.slug}`) },
  ]);
}

/** An admin used every correction someone suggested. `sections` names the parts that changed. */
export function correctionApproved(e: ReportedEvent, sections: string[]): EmailContent {
  return renderEmail(`Your correction is live: ${e.title}`, 'Your correction is live', [
    { type: 'p', text: ['Thank you for correcting "', titleOf(e), '". We have updated the event.'] },
    { type: 'p', text: `We changed: ${sections.join(', ')}.` },
    { type: 'link', text: 'See the event', href: url(`/events/${e.slug}`) },
  ]);
}

/** An admin used some of the corrections someone suggested. */
export function correctionPartlyApproved(e: ReportedEvent, sections: string[]): EmailContent {
  return renderEmail(`We used part of your correction: ${e.title}`, 'We used part of your correction', [
    { type: 'p', text: ['Thank you for correcting "', titleOf(e), '". We used some of your changes.'] },
    { type: 'p', text: `We changed: ${sections.join(', ')}. We left the rest as it was.` },
    { type: 'link', text: 'See the event', href: url(`/events/${e.slug}`) },
  ]);
}

/** An admin turned a correction down. The reason is the admin's own words. */
export function correctionDeclined(e: ReportedEvent, reason: string | null): EmailContent {
  return renderEmail(`We did not make your correction: ${e.title}`, 'We did not make your correction', [
    {
      type: 'p',
      text: [
        'Thank you for suggesting a correction to "',
        titleOf(e),
        reason
          ? '". We checked it and did not change the event, for this reason:'
          : '". We checked it and did not change the event.',
      ],
    },
    ...(reason ? [{ type: 'p' as const, text: reason }] : []),
    { type: 'link', text: 'See the event', href: url(`/events/${e.slug}`) },
  ]);
}

/** Site problems for admins, as the admin banner shows them. */
export function problemsForAdmins(problems: Array<{ message: string; href: string; isNew: boolean }>): EmailContent {
  const n = problems.length;
  return renderEmail(
    `calenda11y: ${n === 1 ? '1 problem needs' : `${n} problems need`} attention`,
    'Something on calenda11y needs attention',
    [
      { type: 'p', text: 'These are the problems the admin pages show now. Each link goes to where to fix it.' },
      {
        type: 'list',
        items: problems.map((p) => ({
          text: p.message,
          href: url(p.href),
          detail: p.isNew ? 'New' : 'Still happening',
        })),
      },
      {
        type: 'p',
        text: 'We email again each day while a problem lasts, and when a new one appears. Nothing is sent once they are fixed.',
      },
    ],
  );
}

/** A change to the site's settings, as admins are told about it. Never holds a password or an import key. */
export type SettingChange =
  | { type: 'maintenance'; on: boolean }
  | { type: 'password' }
  | { type: 'trusted'; action: 'added' | 'removed'; email: string }
  | { type: 'source'; action: 'added' | 'changed' | 'turned on' | 'turned off'; id: string; name: string };

function describeChange(c: SettingChange): { subject: string; did: string; path: string } {
  switch (c.type) {
    case 'maintenance': {
      const state = c.on ? 'on' : 'off';
      return {
        subject: `Maintenance mode is ${state}`,
        did: `turned maintenance mode ${state}`,
        path: '/admin/settings',
      };
    }
    case 'password':
      return {
        subject: 'Maintenance password changed',
        did: 'changed the maintenance password',
        path: '/admin/settings',
      };
    case 'trusted':
      return {
        subject: `Trusted email ${c.action}`,
        did: `${c.action} ${c.email} ${c.action === 'added' ? 'to' : 'from'} the trusted emails`,
        path: '/admin/settings',
      };
    case 'source':
      return {
        subject: `Import source ${c.action}: ${c.name}`,
        did: `${c.action} the import source "${c.name}"`,
        path: `/admin/sources/${c.id}`,
      };
  }
}

/** Tells admins that a setting changed, who changed it and when. */
export function settingChangedForAdmins(change: SettingChange, by: string, at: Date): EmailContent {
  const { subject, did, path } = describeChange(change);
  const when = `${new Intl.DateTimeFormat('en-GB', { dateStyle: 'long', timeStyle: 'short', timeZone: 'UTC' }).format(at)} UTC`;
  return renderEmail(subject, 'A calenda11y setting changed', [
    { type: 'p', text: `${by} ${did}.` },
    { type: 'p', text: `This was on ${when}.` },
    ...zoneBlocks([when]),
    { type: 'link', text: 'See this setting', href: url(path) },
    {
      type: 'p',
      text: "If you don't recognise this change, ask the other admins, then change it back.",
    },
  ]);
}

// ---------------------------------------------------------------------------
// Digest emails
// ---------------------------------------------------------------------------

export function confirmSubscription(confirmLink: string, description: string): EmailContent {
  return renderEmail('Confirm your calenda11y emails', 'Confirm your emails', [
    { type: 'p', text: `Someone, hopefully you, asked to get emails from calenda11y about ${description}.` },
    { type: 'link', text: 'Confirm my emails', href: confirmLink },
    {
      type: 'p',
      text: 'The link works for 7 days. If you did not ask for this, ignore this email and you will not hear from us again.',
    },
  ]);
}

export function manageSubscription(manageLink: string): EmailContent {
  return renderEmail('Your calenda11y emails', 'You already get calenda11y emails', [
    {
      type: 'p',
      text: 'Someone asked to sign this address up for calenda11y emails, but it is already signed up, so nothing has changed.',
    },
    { type: 'p', text: 'To change what you get, or to stop getting emails, use this link:' },
    { type: 'link', text: 'Manage my emails', href: manageLink },
    { type: 'p', text: 'If you did not ask for this, you can ignore this email.' },
  ]);
}

export interface DigestItem {
  title: string;
  url: string;
  when: string;
  where: string;
  summary: string;
  /** "Call for speakers: apply by ...", when the event has one. */
  cfp?: string | null;
  /** The language the title and summary are written in. */
  lang?: string | null;
}

/** A call for speakers in the digest's "closing soon" section. */
export interface CfpItem {
  title: string;
  /** Where to apply. */
  url: string;
  /** "Apply by Monday 8 March 2027" or "Apply before the event starts". */
  deadline: string;
  /** When and where the event is. */
  event: string;
  /** The language the title is written in. */
  lang?: string | null;
}

export function digestEmail(
  heading: string,
  items: DigestItem[],
  manageLink: string,
  unsubscribeLink: string,
  options: { total?: number; listUrl?: string; cfp?: CfpItem[] } = {},
): EmailContent {
  const total = options.total ?? items.length;
  const more = total > items.length;
  const calls = options.cfp ?? [];
  const intro = !items.length
    ? 'No events in this period match your choices, but these calls for speakers are open.'
    : more
      ? `${total} events match your choices. Here are the first ${items.length}.`
      : `${items.length} ${items.length === 1 ? 'event' : 'events'} for you.`;
  return renderEmail(
    heading,
    heading,
    [
      { type: 'p', text: intro },
      ...(items.length
        ? [
            {
              type: 'list' as const,
              items: items.map((i) => ({
                text: i.title,
                href: i.url,
                detail: `${i.when}. ${i.where}.${i.cfp ? ` ${i.cfp}.` : ''}`,
                summary: i.summary,
                lang: i.lang,
              })),
            },
          ]
        : []),
      ...(calls.length
        ? [
            { type: 'h2' as const, text: 'Calls for speakers closing soon' },
            {
              type: 'list' as const,
              // The English deadline goes in the details, so the link is only the (possibly non-English) title.
              items: calls.map((c) => ({
                text: c.title,
                href: c.url,
                detail: `${c.deadline}. ${c.event}.`,
                lang: c.lang,
              })),
            },
          ]
        : []),
      more && options.listUrl
        ? { type: 'link', text: `See all ${total} events on calenda11y`, href: options.listUrl }
        : { type: 'link', text: 'See all events on calenda11y', href: options.listUrl ?? url('/') },
      ...zoneBlocks(items.map((i) => i.when)),
    ],
    [
      { type: 'p', text: 'You get this because you signed up for calenda11y emails.' },
      { type: 'link', text: 'Change what you get', href: manageLink },
      { type: 'link', text: 'Unsubscribe', href: unsubscribeLink },
    ],
  );
}

/** An event in an alert, with what changed (empty for new events). */
export interface AlertItem {
  title: string;
  url: string;
  when: string;
  where: string;
  summary: string;
  reasons: string[];
  /** The language the title and summary are written in. */
  lang?: string | null;
}

/** New and changed events since the person's last alert. */
export function alertEmail(
  added: AlertItem[],
  updated: AlertItem[],
  manageLink: string,
  unsubscribeLink: string,
  options: { total?: number; listUrl?: string } = {},
): EmailContent {
  const shown = added.length + updated.length;
  const total = options.total ?? shown;
  const list = (items: AlertItem[]): Block => ({
    type: 'list',
    items: items.map((i) => ({
      text: i.title,
      href: i.url,
      detail: [...i.reasons, `${i.when}. ${i.where}.`].join('. '),
      summary: i.summary,
      lang: i.lang,
    })),
  });
  const heading = 'New and updated accessibility events';
  return renderEmail(
    heading,
    heading,
    [
      ...(added.length ? [{ type: 'h2' as const, text: 'New' }, list(added)] : []),
      ...(updated.length ? [{ type: 'h2' as const, text: 'Updated' }, list(updated)] : []),
      ...(total > shown && options.listUrl
        ? [
            { type: 'p' as const, text: `These are the first ${shown} of ${total}. See everything new on calenda11y:` },
            { type: 'link' as const, text: 'See all events on calenda11y', href: options.listUrl },
          ]
        : []),
      ...zoneBlocks([...added, ...updated].map((i) => i.when)),
    ],
    [
      { type: 'p', text: 'You get this because you asked for alerts from calenda11y.' },
      { type: 'link', text: 'Change what you get', href: manageLink },
      { type: 'link', text: 'Unsubscribe', href: unsubscribeLink },
    ],
  );
}

// ---------------------------------------------------------------------------
// Sponsor emails
// ---------------------------------------------------------------------------

export function sponsorWelcome(profileLink: string, recurring: boolean): EmailContent {
  return renderEmail('Thank you for sponsoring calenda11y', 'Thank you for sponsoring calenda11y', [
    {
      type: 'p',
      text: recurring
        ? 'Your sponsorship has started. Stripe will email you receipts.'
        : 'Your donation has gone through. Stripe will email you a receipt.',
    },
    {
      type: 'p',
      text: 'Add your name, website and logo to the sponsors page. A person checks them before they appear.',
    },
    { type: 'link', text: 'Set up your sponsor profile', href: profileLink },
    { type: 'p', text: 'The link works once and lasts 30 days. You can always get a new one from the sponsor page.' },
  ]);
}

export function sponsorLinks(profileLink: string, portalLink: string): EmailContent {
  return renderEmail('Your calenda11y sponsorship', 'Your calenda11y sponsorship', [
    { type: 'link', text: 'Change your sponsor profile', href: profileLink },
    { type: 'link', text: 'Manage payments, receipts or cancel', href: portalLink },
    { type: 'p', text: 'Each link works once and lasts 24 hours. If you did not ask for this, ignore this email.' },
  ]);
}

/** A sponsorship as admins see it in an email, for example "Silver, £100 a month". */
export interface SponsorshipInfo {
  /** The tier's name, or null for a one-off donation. */
  tier: string | null;
  /** In pence. */
  amount: number | null;
  interval: 'month' | 'year' | null;
}

function describeSponsorship(s: SponsorshipInfo): string {
  if (!s.tier) return s.amount !== null ? `a donation of ${formatPounds(s.amount)}` : 'a donation';
  if (s.amount === null) return s.tier;
  return `${s.tier}, ${formatPounds(s.amount)}${s.interval ? ` a ${s.interval}` : ''}`;
}

const sponsorEmailed = (emailed: boolean): Block => ({
  type: 'p',
  text: emailed ? 'We emailed the sponsor.' : "We couldn't email the sponsor: Stripe has no address for them.",
});

export function sponsorNewForAdmins(s: SponsorshipInfo): EmailContent {
  const what = describeSponsorship(s);
  return renderEmail(`New sponsor: ${what}`, 'Someone has sponsored calenda11y', [
    { type: 'p', text: `A payment has gone through for ${what}.` },
    {
      type: 'p',
      text: 'Their name, website and logo appear on the admin Sponsors page for you to check, once they send them.',
    },
    { type: 'link', text: 'See sponsors', href: url('/admin/sponsors') },
  ]);
}

export function sponsorPaymentFailed(): EmailContent {
  return renderEmail(
    'Your calenda11y sponsorship payment did not go through',
    'Your sponsorship payment did not go through',
    [
      {
        type: 'p',
        text: 'We could not take your latest sponsorship payment. You stay on the sponsors page while Stripe tries again over the next few days.',
      },
      { type: 'p', text: 'To update your card, ask for a link on the sponsor page. We email it to this address.' },
      { type: 'link', text: 'Manage your sponsorship', href: url('/sponsor/manage') },
      { type: 'p', text: 'If you meant to stop sponsoring, you do not need to do anything.' },
    ],
  );
}

export function sponsorPaymentFailedForAdmins(s: SponsorshipInfo, emailed: boolean): EmailContent {
  return renderEmail(`Sponsor payment failed: ${describeSponsorship(s)}`, "A sponsor's payment did not go through", [
    {
      type: 'p',
      text: `A payment for ${describeSponsorship(s)} failed. Stripe will try again, and the sponsor stays listed meanwhile.`,
    },
    sponsorEmailed(emailed),
    { type: 'link', text: 'See sponsors', href: url('/admin/sponsors') },
  ]);
}

export function sponsorEnded(kind: 'subscription' | 'donation'): EmailContent {
  return renderEmail('Your calenda11y sponsorship has ended', 'Your sponsorship has ended', [
    {
      type: 'p',
      text:
        kind === 'donation'
          ? 'Thank you for supporting calenda11y. Your donation listed you on the sponsors page for 12 months, which have now passed.'
          : 'Thank you for supporting calenda11y. Your sponsorship has ended.',
    },
    {
      type: 'p',
      text: 'Unless you have another sponsorship with us, you are no longer on the sponsors page. You are welcome to sponsor again at any time.',
    },
    { type: 'link', text: 'Sponsor calenda11y', href: url('/sponsor') },
  ]);
}

export function sponsorEndedForAdmins(s: SponsorshipInfo, emailed: boolean): EmailContent {
  return renderEmail(`Sponsorship ended: ${describeSponsorship(s)}`, 'A sponsorship has ended', [
    {
      type: 'p',
      text: `The sponsorship for ${describeSponsorship(s)} has ended. The sponsor stays listed only if they have another sponsorship.`,
    },
    sponsorEmailed(emailed),
    { type: 'link', text: 'See sponsors', href: url('/admin/sponsors') },
  ]);
}
