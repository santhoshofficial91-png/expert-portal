-- Salesman mails (11-12-2026): docs 'salesmail' readable / updatable only by Admin and Sub Admin; sales-mail cron every 30 minutes.
create policy salesmail_sel on public.docs as restrictive for select to authenticated using (col <> 'salesmail' or (select my_role()) in ('Admin','Sub Admin'));
create policy salesmail_upd on public.docs as restrictive for update to authenticated using (col <> 'salesmail' or (select my_role()) in ('Admin','Sub Admin'));
select cron.schedule('sales-mail-auto', '7,37 * * * *', $$select net.http_post(url:='https://ogvltuavclcgbxlyxkhs.supabase.co/functions/v1/sales-mail', headers:=jsonb_build_object('Content-Type','application/json','x-cron-key',(select v from public.app_secrets where k='mail_cron')), body:='{}'::jsonb, timeout_milliseconds:=150000)$$);
