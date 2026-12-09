-- More emails: replies to people who report a problem, notices to submitters
-- when an admin changes their event, admin alerts about site problems, events
-- a source stopped listing, and sponsor payment and ending notices.
--
-- Safe for the code already deployed: new columns have defaults, new
-- parameters are optional, and the old code never reads or clears the new
-- marks.

-- ---------------------------------------------------------------------------
-- Reports
-- ---------------------------------------------------------------------------

-- receipt_sent: the reporter was sent a receipt, so a "resolved" email is
-- allowed too (the receipt is what the per-address limit counts).
-- resolution_emailed_at: kept on the report, not just in the outbox, whose
-- rows are deleted after 90 days.
alter table public.event_reports
  add column receipt_sent boolean not null default false,
  add column resolution_emailed_at timestamptz;

create or replace function public.create_report(p_report jsonb, p_nonce text, p_emails jsonb)
returns uuid
language plpgsql
set search_path = ''
as $$
declare
  v_id uuid;
begin
  begin
    insert into public.submission_nonces (nonce, purpose) values (p_nonce, 'report');
  exception when unique_violation then
    raise exception 'already_submitted' using errcode = 'P0001';
  end;
  insert into public.event_reports (event_id, reason, details, reporter_email, receipt_sent)
  values (
    (p_report ->> 'event_id')::uuid,
    (p_report ->> 'reason')::public.report_reason,
    nullif(p_report ->> 'details', ''),
    nullif(p_report ->> 'reporter_email', ''),
    coalesce((p_report ->> 'receipt_sent')::boolean, false)
  )
  returning id into v_id;
  perform public.enqueue_emails(p_emails);
  return v_id;
end;
$$;

-- Marks a report as dealt with. The email to the reporter is queued in the
-- same transaction, at most once per report. Returns whether this call
-- resolved it (false if it already was).
create function public.resolve_report(p_id uuid, p_admin uuid, p_emails jsonb default '[]'::jsonb)
returns boolean
language plpgsql
set search_path = ''
as $$
declare
  v_resolved boolean;
begin
  update public.event_reports
  set resolved_at = pg_catalog.now(), resolved_by = p_admin
  where id = p_id and resolved_at is null;
  -- Kept before anything else runs: PERFORM changes FOUND.
  v_resolved := found;
  if v_resolved and pg_catalog.jsonb_array_length(p_emails) > 0 then
    update public.event_reports
    set resolution_emailed_at = pg_catalog.now()
    where id = p_id and resolution_emailed_at is null;
    if found then
      perform public.enqueue_emails(p_emails);
    end if;
  end if;
  return v_resolved;
end;
$$;

revoke execute on function public.resolve_report(uuid, uuid, jsonb) from public, anon, authenticated;
grant execute on function public.resolve_report(uuid, uuid, jsonb) to service_role;

-- ---------------------------------------------------------------------------
-- Admin edits, with an email to the person who submitted the event
-- ---------------------------------------------------------------------------

-- Saves an admin's edit and queues the email in one transaction. The columns
-- are the fields of EventRecord (src/lib/forms/event.ts); a test saves every
-- field through here, so a field added there and not here fails it.
-- Returns the new version, or null if the event changed since p_version.
create function public.update_event_with_notice(p_id uuid, p_version integer, p_record jsonb, p_emails jsonb)
returns integer
language plpgsql
set search_path = ''
as $$
declare
  r public.events;
  v_version integer;
begin
  r := pg_catalog.jsonb_populate_record(null::public.events, p_record);
  update public.events e set
    title = r.title,
    summary = r.summary,
    description = r.description,
    lang = r.lang,
    organiser = r.organiser,
    url = r.url,
    all_day = r.all_day,
    starts_at = r.starts_at,
    ends_at = r.ends_at,
    start_date = r.start_date,
    end_date = r.end_date,
    timezone = r.timezone,
    format = r.format,
    types = r.types,
    topics = r.topics,
    country_code = r.country_code,
    city = r.city,
    venue = r.venue,
    price = r.price,
    captions = r.captions,
    sign_language = r.sign_language,
    step_free = r.step_free,
    quiet_room = r.quiet_room,
    hearing_loop = r.hearing_loop,
    remote_attendance = r.remote_attendance,
    access_notes = r.access_notes,
    cfp_url = r.cfp_url,
    cfp_closes_on = r.cfp_closes_on
  where e.id = p_id and e.version = p_version
  returning e.version into v_version;
  if not found then
    return null;
  end if;
  perform public.enqueue_emails(p_emails);
  return v_version;
end;
$$;

revoke execute on function public.update_event_with_notice(uuid, integer, jsonb, jsonb) from public, anon, authenticated;
grant execute on function public.update_event_with_notice(uuid, integer, jsonb, jsonb) to service_role;

-- ---------------------------------------------------------------------------
-- Events a source stopped listing
-- ---------------------------------------------------------------------------

-- A separate mark from review_notice_due: the code deployed before this
-- doesn't know about missing events, so it would clear their notice unsent.
alter table public.events add column missing_notice_due boolean not null default false;

create index events_missing_notice_due on public.events (source_id, id) where missing_notice_due;

create or replace function public.flag_missing_from_source(p_run_id uuid)
returns integer
language plpgsql
set search_path = ''
as $$
declare
  v_source uuid;
  v_status public.import_run_status;
  v_truncated boolean;
  v_count integer := 0;
begin
  select source_id, status, truncated into v_source, v_status, v_truncated from public.import_runs where id = p_run_id;
  if v_status is distinct from 'complete' then
    raise exception 'run_not_complete' using errcode = 'P0001';
  end if;

  -- Events that came back are no longer missing (true even for a partial read).
  update public.events e
  set flags = array_remove(e.flags, 'missing_from_source'), missing_notice_due = false
  where e.source_id = v_source
    and 'missing_from_source' = any (e.flags)
    and exists (select 1 from public.import_items i where i.run_id = p_run_id and i.source_uid = e.source_uid);

  if v_truncated then
    return 0;
  end if;

  update public.events e
  set flags = (select array_agg(distinct f) from unnest(e.flags || array['missing_from_source']) f),
    missing_notice_due = true
  where e.source_id = v_source
    and e.status = 'approved'
    and e.end_instant > pg_catalog.now()
    and not ('missing_from_source' = any (e.flags))
    and not exists (select 1 from public.import_items i where i.run_id = p_run_id and i.source_uid = e.source_uid);
  get diagnostics v_count = row_count;
  return v_count;
end;
$$;

drop function public.complete_import_run(uuid, jsonb, jsonb, jsonb, uuid[]);

-- As before, plus p_missing_notified. The notices are cleared before this
-- run flags missing events, so an event read for this email that goes
-- missing now keeps its new mark for the next email.
create function public.complete_import_run(
  p_run_id uuid,
  p_counts jsonb,
  p_skipped jsonb,
  p_emails jsonb default '[]'::jsonb,
  p_notified uuid[] default '{}'::uuid[],
  p_missing_notified uuid[] default '{}'::uuid[]
)
returns integer
language plpgsql
set search_path = ''
as $$
declare
  v_missing integer;
  v_source uuid;
begin
  update public.import_runs
  set status = 'complete', counts = p_counts, skipped = p_skipped, fetch_cursor = null, finished_at = pg_catalog.now()
  where id = p_run_id and status = 'processing'
  returning source_id into v_source;
  if not found then
    raise exception 'run_not_processing' using errcode = 'P0001';
  end if;
  perform public.enqueue_emails(p_emails);
  update public.events
  set review_notice_due = false
  where id = any (p_notified) and source_id = v_source and review_notice_due;
  update public.events
  set missing_notice_due = false
  where id = any (p_missing_notified) and source_id = v_source and missing_notice_due;
  v_missing := public.flag_missing_from_source(p_run_id);
  update public.import_runs
  set counts = counts || jsonb_build_object('missing_from_source', v_missing)
  where id = p_run_id;
  return v_missing;
end;
$$;

revoke execute on function public.complete_import_run(uuid, jsonb, jsonb, jsonb, uuid[], uuid[]) from public, anon, authenticated;
grant execute on function public.complete_import_run(uuid, jsonb, jsonb, jsonb, uuid[], uuid[]) to service_role;

-- ---------------------------------------------------------------------------
-- Sponsors
-- ---------------------------------------------------------------------------

-- When each notice was sent, kept on the sponsorship (outbox rows are deleted
-- after 90 days). payment_failed_notice_for is the billing period's end.
alter table public.sponsorships
  add column ended_notice_at timestamptz,
  add column payment_failed_notice_for timestamptz;

-- As before, plus p.notices: {payment_failed?: {period_end, emails}, ended?: {emails}}.
-- They're queued only when this snapshot was saved (an older one arriving
-- late is skipped), and each only once per subscription (per period for
-- payment failures).
create or replace function public.apply_stripe_sync(p_event_id text, p_event_type text, p jsonb)
returns text
language plpgsql
set search_path = ''
as $$
declare
  v_sponsor uuid;
  v_rows integer := 0;
  s jsonb := p -> 'sponsorship';
  n jsonb := p -> 'notices';
begin
  if p_event_id is not null then
    insert into public.stripe_events (event_id, type) values (p_event_id, p_event_type) on conflict do nothing;
    if not found then
      return 'duplicate';
    end if;
  end if;

  insert into public.sponsors (stripe_customer_id, contact_email)
  values (p ->> 'customer_id', nullif(p ->> 'email', ''))
  on conflict (stripe_customer_id) do update
    set contact_email = coalesce(excluded.contact_email, public.sponsors.contact_email), updated_at = pg_catalog.now()
  returning id into v_sponsor;

  if s ->> 'kind' = 'subscription' then
    insert into public.sponsorships as t (sponsor_id, kind, tier, billing_interval, stripe_subscription_id, stripe_checkout_session_id,
      stripe_status, paid, amount_minor, currency, active_until, updated_from_stripe_at)
    values (v_sponsor, 'subscription', (s ->> 'tier')::public.sponsor_tier, s ->> 'interval', s ->> 'subscription_id',
      nullif(s ->> 'session_id', ''), s ->> 'status', (s ->> 'paid')::boolean, (s ->> 'amount_minor')::integer, s ->> 'currency',
      (s ->> 'active_until')::timestamptz, (s ->> 'observed_at')::timestamptz)
    on conflict (stripe_subscription_id) do update set
      tier = excluded.tier,
      billing_interval = excluded.billing_interval,
      stripe_status = excluded.stripe_status,
      paid = excluded.paid,
      amount_minor = excluded.amount_minor,
      active_until = excluded.active_until,
      stripe_checkout_session_id = coalesce(t.stripe_checkout_session_id, excluded.stripe_checkout_session_id),
      updated_from_stripe_at = excluded.updated_from_stripe_at
    where t.updated_from_stripe_at <= excluded.updated_from_stripe_at;
    get diagnostics v_rows = row_count;

    if v_rows > 0 and n is not null then
      if n ? 'payment_failed' then
        update public.sponsorships
        set payment_failed_notice_for = (n -> 'payment_failed' ->> 'period_end')::timestamptz
        where stripe_subscription_id = s ->> 'subscription_id'
          and payment_failed_notice_for is distinct from (n -> 'payment_failed' ->> 'period_end')::timestamptz;
        if found then
          perform public.enqueue_emails(n -> 'payment_failed' -> 'emails');
        end if;
      end if;
      if n ? 'ended' then
        update public.sponsorships
        set ended_notice_at = pg_catalog.now()
        where stripe_subscription_id = s ->> 'subscription_id' and ended_notice_at is null;
        if found then
          perform public.enqueue_emails(n -> 'ended' -> 'emails');
        end if;
      end if;
    end if;
  else
    insert into public.sponsorships as t (sponsor_id, kind, tier, stripe_checkout_session_id, stripe_status, paid,
      amount_minor, currency, active_until, updated_from_stripe_at)
    values (v_sponsor, 'one_off', 'donation', s ->> 'session_id', s ->> 'status', (s ->> 'paid')::boolean,
      (s ->> 'amount_minor')::integer, s ->> 'currency', (s ->> 'active_until')::timestamptz, (s ->> 'observed_at')::timestamptz)
    on conflict (stripe_checkout_session_id) do update set
      stripe_status = excluded.stripe_status,
      paid = excluded.paid,
      amount_minor = excluded.amount_minor,
      -- Keep the first paid date's 12 months, even if a late event repeats it.
      active_until = coalesce(t.active_until, excluded.active_until),
      updated_from_stripe_at = excluded.updated_from_stripe_at
    where t.updated_from_stripe_at <= excluded.updated_from_stripe_at;
  end if;

  if p ? 'attempt_id' then
    update public.sponsorship_attempts
    set sponsor_id = v_sponsor, checkout_session_id = coalesce(checkout_session_id, s ->> 'session_id')
    where id = (p ->> 'attempt_id')::uuid;
  end if;

  if p ? 'profile_token_hash' then
    insert into public.tokens (purpose, subject_id, hash, expires_at)
    values ('sponsor_profile', v_sponsor, p ->> 'profile_token_hash', pg_catalog.now() + interval '30 days')
    on conflict (hash) do nothing;
  end if;

  perform public.enqueue_emails(p -> 'emails');
  return 'applied';
end;
$$;

-- Paid one-off donations whose listing ended in the last 7 days and that no
-- email has covered. The window stops a first run emailing long-past donors.
create function public.donations_ended()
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
    and t.active_until > pg_catalog.now() - interval '7 days'
  order by t.active_until;
$$;

-- Marks a donation's ending as emailed and queues the emails, once.
create function public.record_donation_ended(p_sponsorship uuid, p_emails jsonb)
returns boolean
language plpgsql
set search_path = ''
as $$
begin
  update public.sponsorships
  set ended_notice_at = pg_catalog.now()
  where id = p_sponsorship and kind = 'one_off' and ended_notice_at is null;
  if not found then
    return false;
  end if;
  perform public.enqueue_emails(p_emails);
  return true;
end;
$$;

revoke execute on function public.donations_ended() from public, anon, authenticated;
grant execute on function public.donations_ended() to service_role;
revoke execute on function public.record_donation_ended(uuid, jsonb) from public, anon, authenticated;
grant execute on function public.record_donation_ended(uuid, jsonb) to service_role;

-- ---------------------------------------------------------------------------
-- Problem alerts
-- ---------------------------------------------------------------------------

-- One row per problem currently showing in the admin banner.
-- last_emailed_at is null until an email about it is queued.
create table public.admin_problem_notices (
  key text primary key check (length(key) between 1 and 100),
  first_seen_at timestamptz not null default now(),
  last_emailed_at timestamptz
);

-- Only one check runs at a time: overlapping cron calls would otherwise read
-- the same state and both send.
create table public.problem_alert_lease (
  id boolean primary key default true check (id),
  holder uuid,
  lease_until timestamptz not null default '-infinity'
);
insert into public.problem_alert_lease (id) values (true);

alter table public.admin_problem_notices enable row level security;
alter table public.problem_alert_lease enable row level security;
revoke all on public.admin_problem_notices, public.problem_alert_lease from anon, authenticated;

create function public.claim_problem_alerts(p_holder uuid, p_seconds integer)
returns boolean
language plpgsql
set search_path = ''
as $$
begin
  update public.problem_alert_lease
  set holder = p_holder, lease_until = pg_catalog.now() + pg_catalog.make_interval(secs => p_seconds)
  where id and lease_until < pg_catalog.now();
  return found;
end;
$$;

-- Saves one check's outcome and queues its emails together, only while the
-- caller still holds the lease, then releases it.
--   p_seen: every problem showing now (added if new)
--   p_emailed: those this email covers (last_emailed_at moves to now)
--   p_removed: those that have gone
create function public.record_problem_alerts(
  p_holder uuid,
  p_seen text[],
  p_emailed text[],
  p_removed text[],
  p_emails jsonb
)
returns void
language plpgsql
set search_path = ''
as $$
begin
  perform 1 from public.problem_alert_lease
  where id and holder = p_holder and lease_until >= pg_catalog.now()
  for update;
  if not found then
    raise exception 'lease_lost' using errcode = 'P0001';
  end if;
  delete from public.admin_problem_notices where key = any (p_removed);
  insert into public.admin_problem_notices (key) select unnest(p_seen) on conflict (key) do nothing;
  update public.admin_problem_notices set last_emailed_at = pg_catalog.now() where key = any (p_emailed);
  perform public.enqueue_emails(p_emails);
  update public.problem_alert_lease set lease_until = '-infinity' where id;
end;
$$;

revoke execute on function public.claim_problem_alerts(uuid, integer) from public, anon, authenticated;
grant execute on function public.claim_problem_alerts(uuid, integer) to service_role;
revoke execute on function public.record_problem_alerts(uuid, text[], text[], text[], jsonb) from public, anon, authenticated;
grant execute on function public.record_problem_alerts(uuid, text[], text[], text[], jsonb) to service_role;
