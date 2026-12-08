-- Admins get one email when an import run leaves work in the review queue.
--
-- An import marks each event it adds, changes or cancels as needing a notice,
-- in the same write. Completing the run queues the summary emails and clears
-- the mark on the events they cover, in one transaction, so a crash, a failed
-- run or a failed lookup never loses a notice: the next run sends it.

alter table public.events add column review_notice_due boolean not null default false;

create index events_review_notice_due on public.events (source_id, id) where review_notice_due;

drop function public.complete_import_run(uuid, jsonb, jsonb);

create function public.complete_import_run(
  p_run_id uuid,
  p_counts jsonb,
  p_skipped jsonb,
  p_emails jsonb default '[]'::jsonb,
  p_notified uuid[] default '{}'::uuid[]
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
  v_missing := public.flag_missing_from_source(p_run_id);
  update public.import_runs
  set counts = counts || jsonb_build_object('missing_from_source', v_missing)
  where id = p_run_id;
  perform public.enqueue_emails(p_emails);
  update public.events
  set review_notice_due = false
  where id = any (p_notified) and source_id = v_source and review_notice_due;
  return v_missing;
end;
$$;

revoke execute on function public.complete_import_run(uuid, jsonb, jsonb, jsonb, uuid[]) from public, anon, authenticated;
grant execute on function public.complete_import_run(uuid, jsonb, jsonb, jsonb, uuid[]) to service_role;

-- Runs still open when this ships have already processed some events, and
-- won't process them again: mark those, so their completion mentions them.
update public.events e
set review_notice_due = true
from public.import_items i
join public.import_runs r on r.id = i.run_id
where r.status in ('fetching', 'processing')
  and i.outcome in ('created', 'changed')
  and e.source_id = r.source_id
  and e.source_uid = i.source_uid;
