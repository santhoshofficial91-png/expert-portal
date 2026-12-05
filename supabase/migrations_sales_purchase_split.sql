-- Sales data (outstanding, follow-ups, collections, customer mail) only for the sales side; purchase orders only for the purchase side.
drop policy if exists docs_select on public.docs;
create policy docs_select on public.docs for select to public using (
  ((select my_role()) is not null) and (
    (col <> all (array['por','dlv','activity','edits','billing','mat_si','mat_pi','ledgers','mat_cn','mat_dn','mat_pay','mat_rcpt','mat_jv',
                       'entries','followups','payments','contacts','mailthread','mat_po','gm_cost']))
    or (col = 'billing' and (((select my_role()) = any (array['Admin','Sub Admin'])) or ((select my_role()) = 'Executive' and my_has_sub(data->>'sub')) or ((select my_role()) = 'Manager' and mgr_has_sub(data->>'sub'))))
    -- outstanding / follow-ups / collections: the executive of the area, their manager, managers who see the whole dashboard, Admin, Sub Admin
    or (col = any (array['entries','followups','payments']) and (((select my_role()) = any (array['Admin','Sub Admin'])) or ((select my_role()) = 'Manager' and (select my_dash_all()))
        or ((select my_role()) = 'Executive' and my_has_sub(data->>'sub')) or ((select my_role()) = 'Manager' and mgr_has_sub(data->>'sub'))
        or pkey_c(data->>'party') = any ((select my_si_keys())::text[])))
    or (col = any (array['contacts','mailthread']) and (((select my_role()) = any (array['Admin','Sub Admin'])) or ((select my_role()) = 'Manager' and (select my_dash_all()))
        or pkey_c(data->>'party') = any ((select my_si_keys())::text[])))
    -- purchase orders: Admin, Sub Admin, PO desk, stock team, and the purchase executive / manager of that supplier
    or (col = 'mat_po' and (((select my_role()) = any (array['Admin','Sub Admin'])) or is_po_desk() or (select my_can_stock())
        or data->>'by' = (select auth.uid())::text or data->>'exec' = (select auth.uid())::text
        or pkey_c(data->>'supName') = any ((select my_pi_keys())::text[]) or ('G:' || upper(coalesce(data->>'supGst',''))) = any ((select my_pi_keys())::text[])))
    or (col = 'gm_cost' and (select my_role()) = any (array['Admin','Sub Admin']))
    or (col = any (array['activity','edits']) and (((select my_role()) = 'Admin') or (data->>'by') = (select auth.uid())::text or ((select my_role()) = 'Manager' and is_my_exec(data->>'by'))))
    or (col = any (array['mat_si','mat_cn']) and (((select my_role()) = any (array['Admin','Sub Admin'])) or ((select my_role()) = 'Manager' and (select my_dash_all())) or pkey_c(data->>'party') = any ((select my_si_keys())::text[])))
    or (col = any (array['mat_pi','mat_dn']) and (is_po_desk() or ((select my_role()) = any (array['Admin','Sub Admin'])) or pkey_c(data->>'party') = any ((select my_pi_keys())::text[]) or ('G:' || upper(coalesce(data->>'gstin',''))) = any ((select my_pi_keys())::text[])))
    or (col = 'ledgers' and (((select my_role()) = any (array['Admin','Sub Admin']))
        or (data->>'kind' = 'sup' and (is_po_desk() or pkey_c(data->>'name') = any ((select my_pi_keys())::text[]) or ('G:' || upper(coalesce(data->>'gstin',''))) = any ((select my_pi_keys())::text[])))
        or (data->>'kind' = 'cust' and (((select my_role()) = 'Manager' and (select my_dash_all())) or pkey_c(data->>'name') = any ((select my_si_keys())::text[])))))
    or (col = any (array['mat_pay','mat_rcpt','mat_jv']) and (((select my_role()) = any (array['Admin','Sub Admin']))
        or (col <> 'mat_rcpt' and (is_po_desk() or coalesce(data->'pk','[]'::jsonb) ?| (select my_pi_keys())))
        or (col <> 'mat_pay' and (((select my_role()) = 'Manager' and (select my_dash_all())) or coalesce(data->'pk','[]'::jsonb) ?| (select my_si_keys())))))
    or (col = 'dlv' and dlv_can_see(data))
    or (col = 'por' and por_can_see(data))
  )
);

-- PO number check across all purchase orders (a purchase executive now sees only his suppliers' POs)
create or replace function public.po_no_taken(p_no text, p_co text, p_id text)
returns text language sql stable security definer set search_path to 'public' as $$
  select d.data->>'supName' from public.docs d
  where my_role() is not null and d.col = 'mat_po' and d.id <> coalesce(p_id, '')
    and lower(regexp_replace(coalesce(d.data->>'no',''), '\s+', '', 'g')) = lower(regexp_replace(coalesce(p_no,''), '\s+', '', 'g'))
    and coalesce(d.data->>'co', 'B') = coalesce(nullif(p_co, ''), 'B')
  limit 1 $$;
revoke all on function public.po_no_taken(text, text, text) from public, anon;
grant execute on function public.po_no_taken(text, text, text) to authenticated;
