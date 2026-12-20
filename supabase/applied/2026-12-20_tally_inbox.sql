-- Re-applied 20-12-2026 (it was removed on 17-12-2026 in 1bec850); now fed by Ctrl+K in Tally, not a timer.
-- Tally auto sync (Santhosh 17-12-2026): every 30 minutes a script on the Tally cloud PC sends the Day Book of the
-- days that changed and the List of Accounts when a ledger changed. The tally-drop edge function keeps each file in the
-- private "tally-inbox" bucket and lists it here; an Admin's ExpertOne tab with "Auto import" on imports it with the
-- same code as the manual "Import Tally XML" buttons.

create table if not exists public.tally_inbox (
  id          bigserial primary key,
  company     text not null,
  kind        text not null check (kind in ('vouchers', 'masters')),
  path        text not null,
  bytes       integer,
  from_date   date,
  to_date     date,
  alter_id    bigint,
  received_at timestamptz not null default now(),
  status      text not null default 'pending' check (status in ('pending', 'running', 'done', 'failed')),
  claimed_by  uuid,
  claimed_at  timestamptz,
  tries       integer not null default 0,
  result      text,
  done_at     timestamptz
);
create index if not exists tally_inbox_status_idx on public.tally_inbox (status, id);

-- one row per Tally company: when the script last looked, and the last alter ids it sent
create table if not exists public.tally_sync_state (
  company     text primary key,
  last_seen   timestamptz not null default now(),
  alt_vch_id  bigint,
  alt_mst_id  bigint,
  agent       text,
  note        text
);

alter table public.tally_inbox enable row level security;
alter table public.tally_sync_state enable row level security;

drop policy if exists tally_inbox_admin_read on public.tally_inbox;
create policy tally_inbox_admin_read on public.tally_inbox for select to authenticated using (public.my_role() = 'Admin');
drop policy if exists tally_sync_state_admin_read on public.tally_sync_state;
create policy tally_sync_state_admin_read on public.tally_sync_state for select to authenticated using (public.my_role() = 'Admin');
-- no insert / update / delete policies: the edge function writes with the service key, Admins change status only through the two functions below

-- take the oldest waiting file (a file stuck in "running" for 30 minutes, e.g. the tab was closed, is taken again; at most 3 tries)
create or replace function public.tally_inbox_claim()
returns setof public.tally_inbox
language plpgsql security definer set search_path = public as $$
begin
  if public.my_role() is distinct from 'Admin' then raise exception 'Admin only'; end if;
  update public.tally_inbox set status = 'failed', result = 'Stopped 3 times without finishing', done_at = now()
   where status = 'running' and claimed_at < now() - interval '30 minutes' and tries >= 3;
  return query
  update public.tally_inbox t set status = 'running', claimed_by = auth.uid(), claimed_at = now(), tries = t.tries + 1
   where t.id = (select id from public.tally_inbox
                  where status = 'pending' or (status = 'running' and claimed_at < now() - interval '30 minutes')
                  order by id limit 1 for update skip locked)
  returning t.*;
end $$;

create or replace function public.tally_inbox_finish(p_id bigint, p_ok boolean, p_result text)
returns void
language plpgsql security definer set search_path = public as $$
begin
  if public.my_role() is distinct from 'Admin' then raise exception 'Admin only'; end if;
  update public.tally_inbox set status = case when p_ok then 'done' else 'failed' end,
         result = left(coalesce(p_result, ''), 2000), done_at = now()
   where id = p_id and status = 'running' and claimed_by = auth.uid();
end $$;

-- a failed file can be sent again from the app
create or replace function public.tally_inbox_retry(p_id bigint)
returns void
language plpgsql security definer set search_path = public as $$
begin
  if public.my_role() is distinct from 'Admin' then raise exception 'Admin only'; end if;
  update public.tally_inbox set status = 'pending', tries = 0, result = null, claimed_by = null, claimed_at = null, done_at = null
   where id = p_id and status = 'failed';
end $$;

revoke all on function public.tally_inbox_claim() from public, anon;
revoke all on function public.tally_inbox_finish(bigint, boolean, text) from public, anon;
revoke all on function public.tally_inbox_retry(bigint) from public, anon;
grant execute on function public.tally_inbox_claim() to authenticated;
grant execute on function public.tally_inbox_finish(bigint, boolean, text) to authenticated;
grant execute on function public.tally_inbox_retry(bigint) to authenticated;

-- private bucket for the XML files (50 MB a file)
insert into storage.buckets (id, name, public, file_size_limit)
values ('tally-inbox', 'tally-inbox', false, 52428800)
on conflict (id) do nothing;

drop policy if exists tally_inbox_files_admin_read on storage.objects;
create policy tally_inbox_files_admin_read on storage.objects for select to authenticated
  using (bucket_id = 'tally-inbox' and public.my_role() = 'Admin');

-- 20-12-2026: Ctrl+K in TallyPrime (ExpertOne_TallySend.tdl) sends the Day Book to tally-drop.
-- The key written in that TDL is kept here only as its SHA-256 (no policies: only the service key reads it).
create table if not exists public.tally_drop_keys (
  id         bigserial primary key,
  key_sha256 text not null unique,
  label      text,
  enabled    boolean not null default true,
  created_at timestamptz not null default now()
);
alter table public.tally_drop_keys enable row level security;

-- 20-12-2026 (later): Anbu (Sub Admin) may also run the auto import: public.tally_can_import() replaces
-- the Admin-only checks in the three policies and the claim / finish / retry functions (migration tally_inbox_importers).
-- 20-12-2026: Hariharan made Sub Admin and added to tally_can_import() (migration tally_importers_add_hariharan).
