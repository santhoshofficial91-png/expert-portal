-- Expert Internal Task List (Santhosh 31-12-2026): a manager also sees the tasks of enquiries their team CREATED, even when the
-- task is now with someone outside the team (Ragul's enquiry with Malar Rohini → Divakar sees it and can send a prompt).
drop policy if exists ei_tasks_read on public.ei_tasks;
create policy ei_tasks_read on public.ei_tasks for select to authenticated using (
  (select my_role()) = 'Admin'
  or '*' = any ((select my_ei_names())::text[])
  or lower(task_for) = any ((select my_ei_names())::text[])
  or lower(created_by) = any ((select my_ei_names())::text[])
);
