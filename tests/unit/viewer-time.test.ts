import { describe, expect, it } from 'vitest';
import { viewerTimeLine } from '../../src/lib/events/viewer-time.ts';

// A Lisbon evening in winter, when Lisbon is on GMT.
const START = '2027-01-16T18:30:00Z';
const END = '2027-01-16T20:30:00Z';

describe('viewerTimeLine', () => {
  it("gives the visitor's own time and city", () => {
    expect(viewerTimeLine(START, END, 'Europe/Lisbon', 'America/New_York')).toBe('13:30 to 15:30 your time (New York)');
  });

  it('adds the date when it is a different day for the visitor', () => {
    expect(viewerTimeLine(START, END, 'Europe/Lisbon', 'Asia/Tokyo')).toBe(
      '03:30 to 05:30 your time (Tokyo), Sun 17 Jan',
    );
  });

  it('gives nothing when the clocks match, in winter and in summer', () => {
    expect(viewerTimeLine(START, END, 'Europe/Lisbon', 'Europe/London')).toBeNull();
    expect(viewerTimeLine('2027-07-16T17:30:00Z', '2027-07-16T19:30:00Z', 'Europe/Lisbon', 'Europe/London')).toBeNull();
    expect(viewerTimeLine(START, END, 'UTC', 'Etc/UTC')).toBeNull();
  });

  it('shows the line when only the date differs', () => {
    // Honolulu is 10 hours behind UTC and Kiritimati 14 ahead: the same clock time, a day apart.
    expect(
      viewerTimeLine('2027-01-16T20:00:00Z', '2027-01-16T22:00:00Z', 'Pacific/Honolulu', 'Pacific/Kiritimati'),
    ).toBe('10:00 to 12:00 your time (Kiritimati), Sun 17 Jan');
  });

  it('shows the line when only the end time differs', () => {
    // London's clocks go forward at 01:00 UTC on 28 March 2027, during the event.
    expect(viewerTimeLine('2027-03-28T00:30:00Z', '2027-03-28T01:30:00Z', 'UTC', 'Europe/London')).toBe(
      '00:30 to 02:30 your time (London)',
    );
  });

  it("gives both days when the visitor's time runs past midnight", () => {
    // 13:00 to 16:00 in Lisbon is 22:00 to 01:00 in Tokyo.
    expect(viewerTimeLine('2027-01-16T13:00:00Z', '2027-01-16T16:00:00Z', 'Europe/Lisbon', 'Asia/Tokyo')).toBe(
      'Sat 16 Jan 22:00 to Sun 17 Jan 01:00 your time (Tokyo)',
    );
  });

  it('gives both days for an event over several days', () => {
    expect(viewerTimeLine(START, '2027-01-18T20:30:00Z', 'Europe/Lisbon', 'Asia/Tokyo')).toBe(
      'Sun 17 Jan 03:30 to Tue 19 Jan 05:30 your time (Tokyo)',
    );
    expect(viewerTimeLine(START, '2027-01-18T20:30:00Z', 'Europe/Lisbon', 'Europe/London')).toBeNull();
  });

  it('shows the line when only the end day differs', () => {
    // The same start day in both zones, but the event ends after midnight for the visitor only.
    expect(viewerTimeLine('2027-01-16T21:00:00Z', '2027-01-16T23:30:00Z', 'UTC', 'Europe/Berlin')).toBe(
      'Sat 16 Jan 22:00 to Sun 17 Jan 00:30 your time (Berlin)',
    );
  });

  it('names UTC for a visitor on UTC', () => {
    expect(viewerTimeLine(START, END, 'Europe/Berlin', 'Etc/UTC')).toBe('18:30 to 20:30 your time (UTC)');
  });

  it('gives nothing for a missing or broken zone or time', () => {
    expect(viewerTimeLine(START, END, 'Europe/Lisbon', undefined)).toBeNull();
    expect(viewerTimeLine(START, END, 'Europe/Lisbon', '')).toBeNull();
    expect(viewerTimeLine(START, END, 'Europe/Lisbon', 'Not/AZone')).toBeNull();
    expect(viewerTimeLine(START, END, 'Not/AZone', 'America/New_York')).toBeNull();
    expect(viewerTimeLine('nope', END, 'Europe/Lisbon', 'America/New_York')).toBeNull();
    expect(viewerTimeLine(START, 'nope', 'Europe/Lisbon', 'America/New_York')).toBeNull();
  });
});
