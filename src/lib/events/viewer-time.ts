/**
 * The visitor's own time for an event, shown under the event's time once the
 * browser says which time zone it is in. Runs in the browser, so it only uses
 * Intl and has no server imports.
 */
import { zoneCity } from './dates.ts';

/**
 * "13:30 to 15:30 your time (New York)", with ", Sun 17 Jan" when the visitor's
 * day differs from the event's, or "Sat 16 Jan 22:00 to Sun 17 Jan 01:00 your
 * time (Tokyo)" when it runs past the visitor's midnight. Null when it would
 * say the same as the event's own time (same times and days), or when a zone
 * or time isn't valid.
 */
export function viewerTimeLine(
  start: string,
  end: string,
  eventZone: string,
  viewerZone: string | undefined,
): string | null {
  if (!viewerZone) return null;
  const s = new Date(start);
  const e = new Date(end);
  if (Number.isNaN(s.getTime()) || Number.isNaN(e.getTime())) return null;
  try {
    const at = (zone: string) => {
      const clock = new Intl.DateTimeFormat('en-GB', {
        timeZone: zone,
        hour: '2-digit',
        minute: '2-digit',
        hourCycle: 'h23',
      });
      const ymd = new Intl.DateTimeFormat('en-CA', { timeZone: zone });
      return { from: clock.format(s), to: clock.format(e), fromDay: ymd.format(s), toDay: ymd.format(e) };
    };
    const mine = at(viewerZone);
    const theirs = at(eventZone);
    if (
      mine.from === theirs.from &&
      mine.to === theirs.to &&
      mine.fromDay === theirs.fromDay &&
      mine.toDay === theirs.toDay
    )
      return null;
    const day = new Intl.DateTimeFormat('en-GB', {
      timeZone: viewerZone,
      weekday: 'short',
      day: 'numeric',
      month: 'short',
    });
    const who = `your time (${zoneCity(viewerZone)})`;
    if (mine.fromDay !== mine.toDay) return `${day.format(s)} ${mine.from} to ${day.format(e)} ${mine.to} ${who}`;
    const line = `${mine.from} to ${mine.to} ${who}`;
    return mine.fromDay === theirs.fromDay ? line : `${line}, ${day.format(s)}`;
  } catch {
    // An unknown time zone: Intl throws a RangeError. Show only the event's own time.
    return null;
  }
}
