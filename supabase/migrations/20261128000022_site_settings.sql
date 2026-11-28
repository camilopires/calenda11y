-- Site-wide settings, in one row. For now: maintenance mode, which shows
-- visitors a "down for maintenance" page unless they enter the password.
-- Only a scrypt hash of the password is stored. Only the server (service
-- role) can read or change this table.

create table public.site_settings (
  id boolean primary key default true check (id),
  maintenance boolean not null default false,
  maintenance_password_hash text check (maintenance_password_hash is null or maintenance_password_hash like 'scrypt$%'),
  updated_at timestamptz not null default now(),
  updated_by uuid references auth.users (id) on delete set null,
  constraint maintenance_needs_password check (not maintenance or maintenance_password_hash is not null)
);

insert into public.site_settings default values;

alter table public.site_settings enable row level security;
revoke all on public.site_settings from anon, authenticated;
