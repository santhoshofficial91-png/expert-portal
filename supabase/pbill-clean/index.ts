// Purchase Bills Upload: the uploaded bill files are kept for 10 days only (storage space – Santhosh 07-12-2026).
// Runs daily from pg_cron (x-cron-key). Removes the files under pr-files/pbill/<id>/ of bills uploaded more than 10 days ago;
// the bill record (supplier, bill no, amount, status) stays, marked fileGone.
import { createClient } from 'npm:@supabase/supabase-js@2';

const json = (b: unknown, s = 200) => new Response(JSON.stringify(b), { status: s, headers: { 'Content-Type': 'application/json' } });

Deno.serve(async (req) => {
  try {
    const admin = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!);
    const ck = req.headers.get('x-cron-key') || '';
    const { data: s } = await admin.from('app_secrets').select('v').eq('k', 'mail_cron').maybeSingle();
    if (!ck || !s?.v || s.v !== ck) return json({ error: 'not allowed' }, 401);
    const cut = new Date(Date.now() - 10 * 864e5).toISOString();
    const { data: rows, error } = await admin.from('docs').select('id,data').eq('col', 'pbill').lt('data->>at', cut).limit(2000);
    if (error) throw error;
    let files = 0, bills = 0;
    for (const r of rows || []) {
      if (r.data?.fileGone) continue;
      const { data: L } = await admin.storage.from('pr-files').list('pbill/' + r.id, { limit: 100 });
      const names = (L || []).filter((f) => f.name && f.id).map((f) => 'pbill/' + r.id + '/' + f.name);
      if (names.length) { const q = await admin.storage.from('pr-files').remove(names); if (q.error) { console.log('remove', r.id, q.error.message); continue; } files += names.length; }
      await admin.from('docs').update({ data: { ...r.data, fileGone: new Date().toISOString() } }).eq('col', 'pbill').eq('id', r.id);
      bills++;
    }
    return json({ ok: true, bills, files });
  } catch (e) {
    return json({ error: (e as Error).message }, 500);
  }
});
