-- ===== IDEMPOTENT AUTOMATION RUNS & APPROVALS GATES =====
-- Complete migration for automation_runs, approvals, content_calendar (approval_id FK), and system_settings.
-- All tables RLS-enabled, service-role/authenticated policies, and indexes.

-- 1. AUTOMATION_RUNS table: tracks execution state with idempotency
create table if not exists public.automation_runs (
  id uuid primary key default gen_random_uuid(),
  operation text not null,
  idempotency_key text not null unique,
  status text not null default 'running' check (status in ('running', 'succeeded', 'failed', 'pending_approval')),
  error_message text,
  result jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

alter table public.automation_runs enable row level security;
create index if not exists automation_runs_created_idx on public.automation_runs (created_at desc);
create index if not exists automation_runs_idempotency_key_idx on public.automation_runs (idempotency_key);
create index if not exists automation_runs_status_idx on public.automation_runs (status, created_at desc);

revoke all on public.automation_runs from anon, authenticated;

-- Service role can perform all operations; authenticated/anon have no access
do $$ begin
  if not exists (select 1 from information_schema.role_table_grants where table_name='automation_runs' and privilege_type='SELECT' and grantee='authenticated') then
    create policy "automation_runs_service_only" on public.automation_runs for all using (false) with check (false);
  end if;
end $$;

-- 2. APPROVALS table: now with idempotency_key, notification_sent_at, and RLS policies
do $$ begin
  if not exists (select 1 from information_schema.columns where table_name='approvals' and column_name='idempotency_key') then
    alter table public.approvals add column idempotency_key text unique;
  end if;
  if not exists (select 1 from information_schema.columns where table_name='approvals' and column_name='notification_sent_at') then
    alter table public.approvals add column notification_sent_at timestamptz;
  end if;
end $$;

create unique index if not exists approvals_idempotency_key_idx on public.approvals (idempotency_key) where idempotency_key is not null;
create index if not exists approvals_status_idx on public.approvals (status, created_at desc);

alter table public.approvals enable row level security;
revoke all on public.approvals from anon, authenticated;

-- Service role can read/write all approvals
do $$ begin
  if not exists (select 1 from information_schema.role_table_grants where table_name='approvals' and privilege_type='SELECT' and grantee='authenticated') then
    create policy "approvals_service_only" on public.approvals for all using (false) with check (false);
  end if;
end $$;

-- 3. CONTENT_CALENDAR: add approval_id FK column if missing
do $$ begin
  if not exists (select 1 from information_schema.columns where table_name='content_calendar' and column_name='approval_id') then
    alter table public.content_calendar add column approval_id uuid references public.approvals(id) on delete set null;
  end if;
end $$;

create index if not exists content_calendar_approval_id_idx on public.content_calendar (approval_id) where approval_id is not null;

-- 4. SYSTEM_SETTINGS: idempotent table for persistent configuration
create table if not exists public.system_settings (
  key text primary key,
  value jsonb not null default '{}'::jsonb,
  updated_at timestamptz not null default now()
);

alter table public.system_settings enable row level security;
revoke all on public.system_settings from anon, authenticated;

-- Service role only
do $$ begin
  if not exists (select 1 from information_schema.role_table_grants where table_name='system_settings' and privilege_type='SELECT' and grantee='authenticated') then
    create policy "system_settings_service_only" on public.system_settings for all using (false) with check (false);
  end if;
end $$;

-- ===== END IDEMPOTENT MIGRATION =====
