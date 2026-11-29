-- Sales Invoices (mat_si): an Executive sees only the invoices of customers he handles, a Manager those of his executives.
--   Customer owner = the executive set in the Customer List (cust_addr.exec / .mgr); when none is set, the area of the
--   customer in Billing / Outstanding (same rule as billing: the executive's areas, the manager's executives' areas).
--   Managers with "dashboard all" see all, like billing.
-- Purchase Invoices (mat_pi): only the executive of the supplier in the Supplier List (pr_suppliers.exec_id), his manager
--   (mgr_id) or the manager of that executive.
-- Admin and Sub Admin see everything. No owner set → only Admin / Sub Admin.
create or replace function public.pkey_c(t text) returns text language sql immutable as
$$ select lower(regexp_replace(coalesce(t, ''), '[^a-zA-Z0-9]', '', 'g')) $$;

create index if not exists docs_party_c on public.docs (col, public.pkey_c(data->>'party')) where col in ('billing', 'entries', 'cust_addr');
create index if not exists pr_suppliers_name_c on public.pr_suppliers (public.pkey_c(name));
create index if not exists pr_suppliers_gstin_u on public.pr_suppliers (upper(gstin));

create or replace function public.si_visible(p_party text) returns boolean language plpgsql stable security definer set search_path = public as $$
declare r text := my_role(); me text := (select auth.uid())::text; k text := pkey_c(p_party); ex text; mg text;
begin
  if r in ('Admin', 'Sub Admin') then return true; end if;
  if r is null or k = '' then return false; end if;
  if r = 'Manager' and my_dash_all() then return true; end if;
  select coalesce(data->>'exec', ''), coalesce(data->>'mgr', '') into ex, mg from docs where col = 'cust_addr' and pkey_c(data->>'party') = k and coalesce(data->>'exec', '') <> '' limit 1;
  if coalesce(ex, '') <> '' then
    return (r = 'Executive' and ex = me) or (r = 'Manager' and (mg = me or is_my_exec(ex)));
  end if;
  return exists (select 1 from docs b where b.col in ('billing', 'entries') and pkey_c(b.data->>'party') = k
    and ((r = 'Executive' and my_has_sub(b.data->>'sub')) or (r = 'Manager' and mgr_has_sub(b.data->>'sub'))));
end $$;

create or replace function public.pi_visible(p_party text, p_gstin text) returns boolean language plpgsql stable security definer set search_path = public as $$
declare r text := my_role(); me text := (select auth.uid())::text; g text := upper(trim(coalesce(p_gstin, ''))); k text := pkey_c(p_party);
begin
  if r in ('Admin', 'Sub Admin') then return true; end if;
  if r is null then return false; end if;
  return exists (select 1 from pr_suppliers s where ((g <> '' and upper(s.gstin) = g) or (k <> '' and pkey_c(s.name) = k))
    and ((r = 'Executive' and s.exec_id::text = me) or (r = 'Manager' and (s.mgr_id::text = me or is_my_exec(s.exec_id::text)))));
end $$;
revoke execute on function public.si_visible(text), public.pi_visible(text, text) from anon, public;
grant execute on function public.si_visible(text), public.pi_visible(text, text) to authenticated;

drop policy if exists docs_select on public.docs;
create policy docs_select on public.docs for select to public using (
  ((select my_role()) is not null) and (
    ((col <> all (array['activity', 'edits', 'billing', 'mat_si', 'mat_pi'])))
    or ((col = 'billing') and (((select my_role()) = any (array['Admin', 'Sub Admin'])) or (((select my_role()) = 'Executive') and my_has_sub(data->>'sub')) or (((select my_role()) = 'Manager') and mgr_has_sub(data->>'sub'))))
    or ((col = any (array['activity', 'edits'])) and (((select my_role()) = 'Admin') or ((data->>'by') = ((select auth.uid()))::text) or (((select my_role()) = 'Manager') and is_my_exec(data->>'by'))))
    or ((col = 'mat_si') and (((select my_role()) = any (array['Admin', 'Sub Admin'])) or si_visible(data->>'party')))
    or ((col = 'mat_pi') and (((select my_role()) = any (array['Admin', 'Sub Admin'])) or pi_visible(data->>'party', data->>'gstin')))
  ));

-- 3rd step (applied as ledgers_visibility): docs col 'ledgers' (Tally ledgers with opening balance, per company):
--   Admin / Sub Admin all; kind 'sup' like mat_pi (my_pi_keys by name / G:GSTIN); kind 'cust' like mat_si (my_si_keys,
--   managers with dashboard all); other ledgers (bank, expenses …) only Admin / Sub Admin.

-- 4th step (applied as accounting_vouchers_visibility): mat_cn like mat_si, mat_dn like mat_pi; mat_pay / mat_rcpt / mat_jv
--   carry data.pk (the ledgers of the voucher): Admin / Sub Admin, or pk ?| my_pi_keys() (Payment, Journal) / pk ?| my_si_keys()
--   (Receipt, Journal; managers with dashboard all).
