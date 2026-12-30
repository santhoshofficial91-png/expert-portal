-- 2026-12-30 (Santhosh): suppliers come from Tally only.
-- 1) No supplier can be added (or renamed) in ExpertOne unless a Tally supplier ledger of that name is in ExpertOne.
-- 2) A Tally supplier ledger that comes in (ledger sync / import) is added to the Supplier List by itself.
create or replace function public.pr_sup_tally_only() returns trigger language plpgsql security definer set search_path = public as $$
begin
  if tg_op = 'UPDATE' and new.name is not distinct from old.name then return new; end if;
  if not exists (select 1 from public.docs d where d.col = 'ledgers' and d.data->>'kind' = 'sup' and d.data->>'name' = new.name) then
    raise exception 'New suppliers are created in Tally: create the ledger "%" in Tally first, it then comes into ExpertOne by itself. For a sample entry use the Suspense ledger.', new.name using errcode = 'P0001';
  end if;
  return new;
end $$;
drop trigger if exists pr_sup_tally_only on public.pr_suppliers;
create trigger pr_sup_tally_only before insert or update of name on public.pr_suppliers for each row execute function public.pr_sup_tally_only();

create or replace function public.ledger_to_supplier() returns trigger language plpgsql security definer set search_path = public as $$
declare n text := new.data->>'name'; g text := upper(coalesce(trim(new.data->>'gstin'), ''));
begin
  if new.col <> 'ledgers' or coalesce(new.data->>'kind', '') <> 'sup' or coalesce(n, '') = '' then return new; end if;
  if exists (select 1 from public.pr_suppliers s where lower(regexp_replace(s.name, '[^a-zA-Z0-9]', '', 'g')) = lower(regexp_replace(n, '[^a-zA-Z0-9]', '', 'g'))) then return new; end if;
  if g <> '' and exists (select 1 from public.pr_suppliers s where upper(trim(s.gstin)) = g) then return new; end if;   -- same supplier under another company's name
  begin
    insert into public.pr_suppliers(name, under, addr1, addr2, addr3, state, pincode, gstin, pan)
    values (n, 'Sundry Creditors', coalesce(new.data->>'addr1', ''), coalesce(new.data->>'addr2', ''), coalesce(new.data->>'addr3', ''), coalesce(new.data->>'state', ''),
            coalesce(new.data->>'pincode', ''), nullif(g, ''), case when length(g) = 15 then substr(g, 3, 10) else coalesce(new.data->>'pan', '') end);
  exception when others then null;   -- never stop the ledger sync
  end;
  return new;
end $$;
drop trigger if exists ledger_to_supplier on public.docs;
create trigger ledger_to_supplier after insert or update of data on public.docs for each row when (new.col = 'ledgers') execute function public.ledger_to_supplier();
