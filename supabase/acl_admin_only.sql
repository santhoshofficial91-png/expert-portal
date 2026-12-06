-- Santhosh, 06-12-2026: department access matrix (docs col 'acl', id 'matrix').
-- Everyone signed in can read it (the menu needs it); only the Admin can create or change it.
alter policy docs_insert on public.docs with check (
  ((col <> all (array['users','acl'])) and (my_role() is not null))
  or ((col = any (array['users','acl'])) and (my_role() = 'Admin'))
);
alter policy docs_update on public.docs using (
  ((col <> all (array['users','acl'])) and (my_role() is not null))
  or ((col = 'users') and ((my_role() = 'Admin') or (id = ((select auth.uid()))::text)))
  or ((col = 'acl') and (my_role() = 'Admin'))
) with check (
  ((col <> all (array['users','acl'])) and (my_role() is not null))
  or ((col = 'users') and ((my_role() = 'Admin') or (id = ((select auth.uid()))::text)))
  or ((col = 'acl') and (my_role() = 'Admin'))
);
