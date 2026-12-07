-- Daily customer PO mail at 10:00 IST (04:30 UTC), applied 07-12-2026
select cron.schedule('cpo-mail-daily', '30 4 * * *', $$select net.http_post(url:='https://ogvltuavclcgbxlyxkhs.supabase.co/functions/v1/cpo-mail', headers:=jsonb_build_object('Content-Type','application/json','x-cron-key',(select v from public.app_secrets where k='mail_cron')), body:='{}'::jsonb, timeout_milliseconds:=150000)$$);
-- storage for customer PO files (pr-files/cpo/<id>/)
-- cpo_files_insert / cpo_files_select (signed-in users), cpo_files_delete (Admin) – migration cpo_files
