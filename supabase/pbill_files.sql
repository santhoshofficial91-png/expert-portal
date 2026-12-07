-- Purchase Bills Upload: files under pr-files/pbill/<id>/ (applied 07-12-2026)
create policy pbill_files_insert on storage.objects for insert to authenticated with check (bucket_id = 'pr-files' and (storage.foldername(name))[1] = 'pbill' and my_role() is not null);
create policy pbill_files_select on storage.objects for select to authenticated using (bucket_id = 'pr-files' and (storage.foldername(name))[1] = 'pbill' and my_role() is not null);
create policy pbill_files_delete on storage.objects for delete to authenticated using (bucket_id = 'pr-files' and (storage.foldername(name))[1] = 'pbill' and my_role() = 'Admin');
