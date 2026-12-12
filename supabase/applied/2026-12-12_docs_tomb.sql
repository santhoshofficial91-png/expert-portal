-- deleted documents are noted in docs_tomb so the saved copy on each computer drops them on the next refresh
create table if not exists public.docs_tomb (col text not null, id text not null, at timestamptz not null default now(), primary key (col, id));
alter table public.docs_tomb enable row level security;
create policy docs_tomb_sel on public.docs_tomb for select to authenticated using ((select my_role()) is not null);
create index if not exists docs_tomb_at on public.docs_tomb (at);
create or replace function public.docs_tomb_del() returns trigger language plpgsql security definer set search_path = public as $$
begin insert into public.docs_tomb (col, id, at) values (old.col, old.id, now()) on conflict (col, id) do update set at = now(); return old; end $$;
create or replace function public.docs_tomb_ins() returns trigger language plpgsql security definer set search_path = public as $$
begin delete from public.docs_tomb where col = new.col and id = new.id; return new; end $$;
create trigger docs_tomb_del_trg after delete on public.docs for each row execute function public.docs_tomb_del();
create trigger docs_tomb_ins_trg after insert on public.docs for each row execute function public.docs_tomb_ins();
