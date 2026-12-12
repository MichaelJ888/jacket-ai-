create table if not exists public.automation_runs (
  id uuid primary key default gen_random_uuid(),
  operation text not null,
  idempotency_key text not null unique,
  status text not null default 'running' check (status in ('running', 'succeeded', 'failed', 'pending_approval')),
  error_message text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
alter table public.automation_runs enable row level security;
create index if not exists automation_runs_created_idx on public.automation_runs (created_at desc);
revoke all on public.automation_runs from anon, authenticated;

alter table public.approvals add column if not exists idempotency_key text;
alter table public.approvals add column if not exists notification_sent_at timestamptz;
create unique index if not exists approvals_idempotency_key_idx on public.approvals (idempotency_key) where idempotency_key is not null;
alter table public.content_calendar add column if not exists approval_id uuid references public.approvals(id);
