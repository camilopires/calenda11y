-- Suggested corrections: a report can carry corrected event details, which an
-- admin approves (all or some of them) or declines.
--
-- Also deletes reports 90 days after they were dealt with.
--
-- Safe for the code already deployed: new columns are optional, and that code
-- never creates a correction.

alter table public.event_reports
  -- See Correction in src/lib/forms/correction.ts.
  add column correction jsonb check (correction is null or jsonb_typeof(correction) = 'object'),
  add column outcome text check (outcome in ('approved', 'partly_approved', 'declined', 'already_correct')),
  add column decline_reason text check (length(decline_reason) <= 2000),
  add constraint event_reports_correction_reason check (
    correction is null or reason in ('wrong_details', 'access_problem')
  ),
  -- Only corrections have an outcome, and exactly while they're dealt with. So
  -- neither "dealt with" nor "open again" can be set without going through
  -- the functions below.
  add constraint event_reports_outcome check (
    case when correction is null then outcome is null
    else (resolved_at is null) = (outcome is null) end
  ),
  add constraint event_reports_decline_reason check (decline_reason is null or outcome is not distinct from 'declined');

-- As before, plus the correction, and an id the caller may choose (so the
-- email to admins can link to it).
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
  insert into public.event_reports (id, event_id, reason, details, reporter_email, receipt_sent, correction)
  values (
    coalesce((p_report ->> 'id')::uuid, gen_random_uuid()),
    (p_report ->> 'event_id')::uuid,
    (p_report ->> 'reason')::public.report_reason,
    nullif(p_report ->> 'details', ''),
    nullif(p_report ->> 'reporter_email', ''),
    coalesce((p_report ->> 'receipt_sent')::boolean, false),
    nullif(p_report -> 'correction', 'null'::jsonb)
  )
  returning id into v_id;
  perform public.enqueue_emails(p_emails);
  return v_id;
end;
$$;

-- As before, but a correction is refused: it needs decide_correction.
create or replace function public.resolve_report(p_id uuid, p_admin uuid, p_emails jsonb default '[]'::jsonb)
returns boolean
language plpgsql
set search_path = ''
as $$
declare
  v_resolved boolean;
begin
  if exists (select 1 from public.event_reports where id = p_id and correction is not null) then
    raise exception 'is_correction' using errcode = 'P0001';
  end if;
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

-- An admin's decision on a correction, all in one transaction:
--  * approved, partly_approved: saves p_record as the event's details;
--  * already_correct: the event already says what was suggested, so it isn't
--    touched;
--  * declined: closes it, with an optional reason.
-- All but declined need the event to be at the version the admin saw. The
-- reporter is emailed at most once per report, as in resolve_report.
-- Returns 'done', 'already_resolved' or 'version_conflict'; only 'done'
-- changes anything.
create function public.decide_correction(
  p_id uuid,
  p_admin uuid,
  p_outcome text,
  p_version integer default null,
  p_record jsonb default null,
  p_reason text default null,
  p_reporter_emails jsonb default '[]'::jsonb,
  p_submitter_emails jsonb default '[]'::jsonb
)
returns text
language plpgsql
set search_path = ''
as $$
declare
  v public.event_reports;
begin
  select * into v from public.event_reports where id = p_id and correction is not null for update;
  if not found then
    raise exception 'not_found' using errcode = 'P0001';
  end if;
  if v.resolved_at is not null then
    return 'already_resolved';
  end if;

  if p_outcome in ('approved', 'partly_approved') then
    if p_record is null or p_version is null then
      raise exception 'Approving needs the event details and version' using errcode = 'check_violation';
    end if;
    if public.update_event_with_notice(v.event_id, p_version, p_record, p_submitter_emails) is null then
      return 'version_conflict';
    end if;
  elsif p_outcome = 'already_correct' then
    -- Locked, so the event can't change before this is saved.
    perform 1 from public.events where id = v.event_id and version = p_version for share;
    if not found then
      return 'version_conflict';
    end if;
  end if;

  update public.event_reports
  set resolved_at = pg_catalog.now(), resolved_by = p_admin, outcome = p_outcome,
      decline_reason = case when p_outcome = 'declined' then nullif(p_reason, '') end
  where id = p_id;

  if pg_catalog.jsonb_array_length(p_reporter_emails) > 0 and v.resolution_emailed_at is null then
    update public.event_reports set resolution_emailed_at = pg_catalog.now() where id = p_id;
    perform public.enqueue_emails(p_reporter_emails);
  end if;
  return 'done';
end;
$$;

-- Opens a report again. Refused (false) once a correction has changed the
-- event, because opening it again wouldn't change the event back.
create function public.reopen_report(p_id uuid)
returns boolean
language plpgsql
set search_path = ''
as $$
begin
  update public.event_reports
  set resolved_at = null, resolved_by = null, outcome = null, decline_reason = null
  where id = p_id and resolved_at is not null
    and (outcome is null or outcome in ('declined', 'already_correct'));
  return found;
end;
$$;

-- As before, plus old reports.
create or replace function public.run_cleanup()
returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  v jsonb := '{}'::jsonb;
  n integer;
begin
  delete from public.rate_limits where window_start < pg_catalog.now() - interval '2 days';
  get diagnostics n = row_count; v := v || jsonb_build_object('rate_limits', n);

  delete from public.admin_drafts where expires_at < pg_catalog.now();
  get diagnostics n = row_count; v := v || jsonb_build_object('admin_drafts', n);

  -- Submitters' email addresses are kept until 90 days after the event ends.
  update public.events_private p set submitter_email = null, submitter_name = null, updated_at = pg_catalog.now()
  from public.events e
  where e.id = p.event_id and p.submitter_email is not null and e.end_instant < pg_catalog.now() - interval '90 days';
  get diagnostics n = row_count; v := v || jsonb_build_object('submitter_emails', n);

  -- Copies of emails are kept 90 days once they're finished with, whatever
  -- happened to them. A cancelled one stuck in sending (its sender stopped)
  -- goes once its lease has run out.
  delete from public.email_outbox
  where (status not in ('queued', 'sending') and updated_at < pg_catalog.now() - interval '90 days')
     or (cancelled_at is not null and status = 'sending' and lease_until < pg_catalog.now());
  get diagnostics n = row_count; v := v || jsonb_build_object('old_emails', n);

  delete from public.import_runs where finished_at < pg_catalog.now() - interval '30 days';
  get diagnostics n = row_count; v := v || jsonb_build_object('import_runs', n);

  delete from public.import_items i using public.import_runs r
  where r.id = i.run_id and r.finished_at < pg_catalog.now() - interval '7 days';
  get diagnostics n = row_count; v := v || jsonb_build_object('import_items', n);

  -- Place searches are kept 30 days (OpenStreetMap asks for caching).
  delete from public.place_lookups where looked_up_at < pg_catalog.now() - interval '30 days';
  get diagnostics n = row_count; v := v || jsonb_build_object('place_lookups', n);

  delete from public.job_runs where started_at < pg_catalog.now() - interval '30 days';
  get diagnostics n = row_count; v := v || jsonb_build_object('job_runs', n);

  -- Reports, with the reporter's address and any suggested correction, go 90
  -- days after they were dealt with. Open ones are never deleted.
  delete from public.event_reports where resolved_at < pg_catalog.now() - interval '90 days';
  get diagnostics n = row_count; v := v || jsonb_build_object('old_reports', n);

  -- Used form codes (submission_nonces) are never deleted, because signed
  -- forms never expire (WCAG 2.2.3).

  return v;
end;
$$;

revoke execute on function public.decide_correction(uuid, uuid, text, integer, jsonb, text, jsonb, jsonb) from public, anon, authenticated;
grant execute on function public.decide_correction(uuid, uuid, text, integer, jsonb, text, jsonb, jsonb) to service_role;
revoke execute on function public.reopen_report(uuid) from public, anon, authenticated;
grant execute on function public.reopen_report(uuid) to service_role;
