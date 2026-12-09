-- donations_ended used a rolling 7-day window, so a donation whose email was
-- missed for over a week (a long outage) was never emailed. Now it lists
-- every unsent one that ended since this feature shipped; p_since only
-- leaves out donations that ended before then.
--
-- The code deployed before this calls it with no arguments, which still works.

drop function public.donations_ended();

create function public.donations_ended(p_since timestamptz default '2026-12-09T00:00:00Z')
returns table (id uuid, contact_email text, amount_minor integer, currency text)
language sql
stable
set search_path = ''
as $$
  select t.id, s.contact_email::text, t.amount_minor, t.currency::text
  from public.sponsorships t
  join public.sponsors s on s.id = t.sponsor_id
  where t.kind = 'one_off'
    and t.paid
    and t.ended_notice_at is null
    and t.active_until <= pg_catalog.now()
    and t.active_until > p_since
  order by t.active_until;
$$;

revoke execute on function public.donations_ended(timestamptz) from public, anon, authenticated;
grant execute on function public.donations_ended(timestamptz) to service_role;
