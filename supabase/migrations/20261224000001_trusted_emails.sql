-- Email addresses admins trust: events and reports sent with one skip the
-- rate limits and spam checks. Every event is still reviewed. Kept here and
-- never in the code, which is public. Only the server (service role) can
-- read or change this table.

create table public.trusted_emails (
  email extensions.citext primary key check (length(email::text) between 3 and 254),
  created_at timestamptz not null default now(),
  added_by uuid references auth.users (id) on delete set null
);

alter table public.trusted_emails enable row level security;
revoke all on public.trusted_emails from anon, authenticated;
grant select, insert, update, delete on public.trusted_emails to service_role;
