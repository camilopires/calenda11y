import { describe, expect, it } from 'vitest';
import { appliedFilters } from '../../src/lib/events/applied.ts';
import { parseFilters } from '../../src/lib/events/predicates.ts';

const tagsFor = (path: string) => {
  const url = new URL(path, 'https://calenda11y.test');
  return appliedFilters(parseFilters(url.searchParams).filters, url);
};
const hrefOf = (path: string, label: string) => {
  const tag = tagsFor(path).find((t) => t.label === label);
  if (!tag) throw new Error(`no tag "${label}" for ${path}`);
  return tag.href;
};
const paramsOf = (href: string) => new URL(href, 'https://calenda11y.test').searchParams;

describe('appliedFilters', () => {
  it('has no tags without filters', () => {
    expect(tagsFor('/')).toEqual([]);
    expect(tagsFor('/?page=2')).toEqual([]);
  });

  it('labels every kind of filter, in the order of the form', () => {
    const labels = tagsFor(
      '/?q=braille&country=PT&range=3-months&price=free&format=online&type=conference&type=workshop&cfp=open&topic=law&access=captions',
    ).map((t) => t.label);
    expect(labels).toEqual([
      'Search: “braille”',
      'Portugal',
      'The next 3 months',
      'Free',
      'Online',
      'Conference',
      'Workshop',
      'Open for speakers',
      'Law and compliance',
      'Live captions',
    ]);
  });

  it('labels online-only, the rest of this month, a month and chosen dates', () => {
    expect(tagsFor('/?country=online').map((t) => t.label)).toEqual(['Online, from anywhere']);
    expect(tagsFor('/?range=this-month').map((t) => t.label)).toEqual(['The rest of this month']);
    expect(tagsFor('/?range=2027-03').map((t) => t.label)).toEqual(['March 2027']);
    expect(tagsFor('/?range=custom&from=2027-03-14&to=2027-03-28').map((t) => t.label)).toEqual([
      'From Sunday 14 March 2027',
      'To Sunday 28 March 2027',
    ]);
  });

  it('removes only that one value, and goes back to the first page', () => {
    const href = hrefOf('/?format=online&format=in_person&price=free&page=3', 'Online');
    const p = paramsOf(href);
    expect(p.getAll('format')).toEqual(['in_person']);
    expect(p.get('price')).toBe('free');
    expect(p.has('page')).toBe(false);
    expect(href.startsWith('/?')).toBe(true);
  });

  it('links to the bare page when the last filter is removed', () => {
    expect(hrefOf('/?price=free', 'Free')).toBe('/');
  });

  it('removes a place with its position, distance and online choice', () => {
    const href = hrefOf(
      '/?near=Leeds&near_from=Leeds&at=53.8,-1.55&u=mi&within=25&online=include&price=paid',
      'Within 25 miles of Leeds',
    );
    expect([...paramsOf(href).keys()]).toEqual(['price']);
  });

  it('removes a topic whichever spelling the link used', () => {
    const href = hrefOf('/?topic=assistive_tech&topic=law', 'Assistive technology');
    expect(paramsOf(href).getAll('topic')).toEqual(['law']);
  });

  it('keeps the other date, and drops "custom" with the last date', () => {
    const fromGone = paramsOf(hrefOf('/?range=custom&from=2027-03-14&to=2027-03-28', 'From Sunday 14 March 2027'));
    expect(fromGone.get('to')).toBe('2027-03-28');
    expect(fromGone.get('range')).toBe('custom');
    const allGone = paramsOf(hrefOf('/?range=custom&to=2027-03-28', 'To Sunday 28 March 2027'));
    expect(allGone.has('range')).toBe(false);
    expect(allGone.has('to')).toBe(false);
  });

  it('goes back to any date, not a "When" choice left behind, when the last date goes', () => {
    const p = paramsOf(hrefOf('/?range=3-months&from=2027-03-14&price=free', 'From Sunday 14 March 2027'));
    expect([...p.keys()]).toEqual(['price']);
  });

  it('removes a month with any dates left behind from an earlier search', () => {
    const p = paramsOf(hrefOf('/?range=2027-03&from=2027-01-01&price=free', 'March 2027'));
    expect([...p.keys()]).toEqual(['price']);
  });

  it('keeps input that is still being fixed or looked up', () => {
    // An invalid date stays, so its error still shows.
    expect(paramsOf(hrefOf('/?from=nope&price=free', 'Free')).get('from')).toBe('nope');
    // A place not yet looked up is looked up again, not dropped.
    expect(paramsOf(hrefOf('/?near=Medway&price=free', 'Free')).get('near')).toBe('Medway');
    expect(tagsFor('/?near=Medway&price=free').map((t) => t.label)).toEqual(['Free']);
  });

  it('never makes past events or the calendar month a tag, and keeps them in links', () => {
    expect(tagsFor('/?when=past&price=free').map((t) => t.label)).toEqual(['Free']);
    expect(paramsOf(hrefOf('/?when=past&price=free', 'Free')).get('when')).toBe('past');
    const href = hrefOf('/calendar?month=2027-05&price=free', 'Free');
    expect(href).toBe('/calendar?month=2027-05');
  });
});
