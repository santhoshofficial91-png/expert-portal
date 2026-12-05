import { createClient } from 'npm:@supabase/supabase-js@2';
import nodemailer from 'npm:nodemailer@6.9.14';

// Admin: invoice details to managers (sales manager of the customer's executive + purchase managers of the teams that bought the products).
// One call = one mail (one manager). From finance@; accounts@, bala@ and sam@ always in CC.
const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};
const json = (b: unknown, s = 200) => new Response(JSON.stringify(b), { status: s, headers: { ...cors, 'Content-Type': 'application/json' } });
const emails = (v: unknown) => (Array.isArray(v) ? v : String(v ?? '').split(/[,;\s]+/)).map((x) => String(x).trim()).filter((x) => /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(x));
const MAIL_USER = Deno.env.get('GMAIL_USER') || 'finance@expertcorporatesolutions.com';
const MAIL_PASS = (Deno.env.get('GMAIL_APP_PASSWORD') || '').replace(/\s+/g, '');
const MUST_CC = ['accounts@expertcorporatesolutions.com', 'bala@expertcorporatesolutions.com', 'sam@expertcorporatesolutions.com'];
const url = Deno.env.get('SUPABASE_URL')!;
const admin = createClient(url, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!);

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors });
  try {
    const caller = createClient(url, Deno.env.get('SUPABASE_ANON_KEY')!, { global: { headers: { Authorization: req.headers.get('Authorization') ?? '' } } });
    const { data: { user } } = await caller.auth.getUser();
    if (!user) return json({ error: 'Not signed in' }, 401);
    const { data: me } = await admin.from('docs').select('data').eq('col', 'users').eq('id', user.id).maybeSingle();
    if (!me?.data || me.data.active === false || me.data.role !== 'Admin') return json({ error: 'Only the Admin can send this mail' }, 403);
    if (!MAIL_PASS) return json({ error: 'Mail is not set up' }, 503);
    const body = await req.json();
    if (body.action === 'status') return json({ ready: true, from: MAIL_USER });
    const to = emails(body.to);
    if (!to.length) return json({ error: 'No recipient' }, 400);
    const skip = new Set([...to, MAIL_USER].map((x) => x.toLowerCase()));
    const cc = [...new Set([...emails(body.cc), ...MUST_CC].map((x) => x.toLowerCase()))].filter((x) => !skip.has(x));
    const subject = String(body.subject ?? '').slice(0, 200) || 'Invoice details';
    const html = String(body.html ?? '');
    if (!html || html.length > 2_000_000) return json({ error: 'Mail body missing or too large' }, 400);
    const files = (Array.isArray(body.files) ? body.files : []).filter((f: any) => f && f.filename && f.content).slice(0, 3)
      .map((f: any) => ({ filename: String(f.filename).slice(0, 150), content: String(f.content), encoding: 'base64', contentType: f.contentType || undefined }));
    const tr = nodemailer.createTransport({ host: 'smtp.gmail.com', port: 465, secure: true, auth: { user: MAIL_USER, pass: MAIL_PASS } });
    const info = await tr.sendMail({ from: { name: 'Accounts Department - Expert Corporate Solutions', address: MAIL_USER }, to, cc, subject, html, attachments: files });
    await admin.from('docs').upsert({ col: 'activity', id: 'a_mgr_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
      data: { at: new Date().toISOString(), by: user.id, byName: me.data.name || 'Admin', action: 'Sales', detail: `Invoice details mailed to ${to.join(', ')} (${body.count ?? '?'} invoices)` } });
    return json({ ok: true, id: info.messageId, to, cc });
  } catch (e) {
    return json({ error: (e as Error).message }, 500);
  }
});
