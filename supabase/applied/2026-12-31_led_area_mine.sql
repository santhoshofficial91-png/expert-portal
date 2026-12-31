-- Area from Tally "Under" for executives and managers (Santhosh 31-12-2026): they cannot read the ledgers table, so the
-- customer → area link made today (ledAreaOf) worked only for Admin. This returns ONLY the Expert customer ledgers whose
-- Under is one of the caller's own areas (an executive's areas; a manager's own + his executives' areas) – name and area, nothing else.
create or replace function public.led_area_mine()
returns table(name text, grp text) language sql stable security definer set search_path = public as $$
  with me as (select (select auth.uid())::text uid, (select my_role()) r),
  areas as (
    select lower(x) a from public.docs u, me, jsonb_array_elements_text(coalesce(u.data->'subs','[]'::jsonb)) x
     where u.col = 'users' and (u.id = me.uid
       or (me.r = 'Manager' and u.data->>'role' = 'Executive' and coalesce(u.data->>'active','true') <> 'false' and u.data->>'managerId' = me.uid))
  )
  select l.data->>'name', l.data->>'group' from public.docs l
   where l.col = 'ledgers' and coalesce(l.data->>'co','E') = 'E' and coalesce(l.data->>'kind','') <> 'sup'
     and lower(l.data->>'group') in (select a from areas)
$$;
revoke all on function public.led_area_mine() from public, anon;
grant execute on function public.led_area_mine() to authenticated;
