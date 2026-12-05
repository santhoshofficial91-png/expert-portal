-- Santhosh, 05-12-2026: a payment request on a PO always carries that PO's supplier.
-- Whatever supplier name is sent, the database replaces it with the supplier in the PO Master (on a new request, or when PO / supplier is changed).
create or replace function public.pr_supplier_from_po() returns trigger
language plpgsql security definer set search_path = public as $$
declare s text;
begin
  if coalesce(trim(new.po), '') = '' then return new; end if;
  if tg_op = 'UPDATE' and new.po is not distinct from old.po and new.supplier is not distinct from old.supplier then return new; end if;
  select supplier into s from public.pr_po where lower(trim(po_num)) = lower(trim(new.po)) order by n limit 1;
  if s is not null and s <> '' then new.supplier := s; end if;
  return new;
end $$;
drop trigger if exists pr_zy_supplier_from_po on public.pr_payments;
create trigger pr_zy_supplier_from_po before insert or update on public.pr_payments
  for each row execute function public.pr_supplier_from_po();
