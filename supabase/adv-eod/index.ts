import { createClient } from 'npm:@supabase/supabase-js@2';
// Payment advice mails at 7 pm (pg_cron, x-cron-key; Santhosh 11-12-2026): every Supplier Payment Request (with an imported advice)
// and Expense Request marked Paid from 11-12-2026 on whose advice mail has not gone yet is sent now through advice-mail, with the
// advice PDF saved with it (an expense paid by hand goes with its own details). The Admin gets one notification: what went, and
// what could not go with the reason.
const url = Deno.env.get('SUPABASE_URL')!, SRK = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
const admin = createClient(url, SRK);
const json = (b: unknown, s = 200) => new Response(JSON.stringify(b), { status: s, headers: { 'Content-Type': 'application/json' } });
/* 7 pm every day (pg_cron, ?eod=1): every Supplier Payment Request and Expense Request marked Paid from 11-12-2026 on whose payment
   advice mail has not gone yet is sent now, with the advice PDF saved with it (an expense paid by hand goes with its own details).
   What could not go is listed to the Admin as a notification, with the reason (Santhosh 11-12-2026). */
const EOD_FROM = Date.parse('2026-12-10T18:30:00Z');   // 11-12-2026 00:00 IST
async function eod(key: string) {
  const sent = new Set(((await admin.from('docs').select('data').eq('col', 'advmail')).data || []).map((x: any) => String(x.data?.id || '')));
  const E = ((await admin.from('pr_expenses').select('id,status,paid_at,advice').eq('status', 'Paid').gte('paid_at', EOD_FROM)).data || []).filter((r: any) => !sent.has(r.id)).map((r: any) => ({ kind: 'exp', id: r.id }));
  const P = ((await admin.from('pr_payments').select('id,status,paid_at,advice').eq('status', 'Paid').gte('paid_at', EOD_FROM)).data || []).filter((r: any) => !sent.has(r.id) && r.advice).map((r: any) => ({ kind: 'pay', id: r.id }));
  const ok: string[] = [], bad: string[] = [];
  for (const x of [...P, ...E]) {
    try { const r = await fetch(url + '/functions/v1/advice-mail', { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-internal': key, Authorization: 'Bearer ' + SRK, apikey: SRK }, body: JSON.stringify(x) });
      const j = await r.json().catch(() => ({})); if (j.ok) ok.push(x.id); else bad.push(x.id + ' – ' + (j.error || 'not sent')); }
    catch (e) { bad.push(x.id + ' – ' + String((e as Error).message || e)); }
  }
  if (ok.length || bad.length) {
    const ids = ((await admin.from('docs').select('id,data').eq('col', 'users')).data || []).filter((r: any) => r.data && r.data.active !== false && r.data.role === 'Admin').map((r: any) => r.id);
    const title = bad.length ? `Payment advice mails: ${bad.length} not sent` : `Payment advice mails sent at 7 pm: ${ok.length}`;
    const body = (ok.length ? `Sent now (${ok.length}): ${ok.join(', ')}.` : '') + (bad.length ? ` NOT sent (${bad.length}) – please check: ${bad.join('; ')}.` : '');
    if (ids.length) await admin.from('portal_notes').insert({ sender: null, sender_name: 'Payment mails', kind: 'event', title, body: body.trim(), audience: 'users', target: ids, link: 'pay' });
  }
  return { ok: true, sent: ok, failed: bad };
}


Deno.serve(async (req) => {
  try {
    const ck = req.headers.get('x-cron-key'); if (!ck) return json({ error: 'Bad key' }, 401);
    const { data: k } = await admin.from('app_secrets').select('v').eq('k', 'mail_cron').maybeSingle(); if (!k || k.v !== ck) return json({ error: 'Bad key' }, 401);
    return json(await eod(ck));
  } catch (e) { return json({ error: String((e as Error).message || e) }, 500); }
});
