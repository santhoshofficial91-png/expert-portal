-- Expert Internal task list copied into Expert One (Santhosh, 22-12-2026).
-- The ei-task-sync function signs in to expertinternal.in, reads task_list.php and saves every row here.
-- One row per Expert Internal task (task_id from task_profile.php?task_id=...).
-- Read-only copy: nothing is written back to Expert Internal.
create table if not exists public.ei_tasks (
  task_id     bigint primary key,
  enq_no      text,
  company     text,
  product     text,
  budget      numeric,
  qty         numeric,
  value_lakh  numeric,            -- third number of "Budget - Qty - Value" (as shown in Expert Internal)
  bqv_text    text,               -- the column exactly as shown
  created_by  text,
  created_on  date,
  task_for    text,
  status      text,
  sub_status  text,
  timer_text  text,               -- e.g. "3 mins ago"
  last_change timestamptz,        -- worked out from timer_text at sync time
  is_open     boolean not null default true,   -- false once the task is no longer in Expert Internal's task list
  first_seen  timestamptz not null default now(),
  last_seen   timestamptz not null default now(),
  closed_seen timestamptz
);
create index if not exists ei_tasks_open_idx on public.ei_tasks (is_open, last_change desc);
create index if not exists ei_tasks_task_for_idx on public.ei_tasks (task_for);

-- one row per sync run (the page shows the last one)
create table if not exists public.ei_sync_log (
  id        bigserial primary key,
  at        timestamptz not null default now(),
  ok        boolean not null,
  rows_read integer,
  added     integer,
  closed    integer,
  ms        integer,
  msg       text,
  by_user   uuid
);

alter table public.ei_tasks enable row level security;
alter table public.ei_sync_log enable row level security;

-- only the Admin and Sub Admins can read the copy for now; the sync function writes with the service key
drop policy if exists ei_tasks_read on public.ei_tasks;
create policy ei_tasks_read on public.ei_tasks for select to authenticated using (my_role() in ('Admin', 'Sub Admin'));
drop policy if exists ei_sync_log_read on public.ei_sync_log;
create policy ei_sync_log_read on public.ei_sync_log for select to authenticated using (my_role() in ('Admin', 'Sub Admin'));

-- Every 15 minutes (applied 22-12-2026)
select cron.schedule('ei-task-sync-15m', '*/15 * * * *', $$select net.http_post(url:='https://ogvltuavclcgbxlyxkhs.supabase.co/functions/v1/ei-task-sync', headers:=jsonb_build_object('Content-Type','application/json','x-cron-key',(select v from public.app_secrets where k='mail_cron')), body:='{}'::jsonb, timeout_milliseconds:=120000)$$);
