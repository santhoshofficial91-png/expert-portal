import { createClient } from 'npm:@supabase/supabase-js@2';
import nodemailer from 'npm:nodemailer@6.9.14';

// Payment advice mail: one mail per Paid supplier payment request or expense request (kind 'exp'), sent from accounts@ when the admin imports the payment advice.
// To = requester, CC = requester's manager + fixed CC list. The advice PDF goes as the attachment.
const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};
const json = (b: unknown, s = 200) => new Response(JSON.stringify(b), { status: s, headers: { ...cors, 'Content-Type': 'application/json' } });
const E = (s: unknown) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]!));
const ok = (x: unknown) => /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(String(x || '').trim());

const FROM = Deno.env.get('ACCOUNTS_MAIL_USER') || 'accounts@expertcorporatesolutions.com';
const PASS = (Deno.env.get('ACCOUNTS_APP_PASSWORD') || '').replace(/\s+/g, '');
const FIXED_CC = ['bala@expertcorporatesolutions.com', 'sam@expertcorporatesolutions.com', 'shanmugam@expertcorporatesolutions.com'];
// Hariharan (accounts3@) gets every advice; management (Bala, Sam, Shanmugam) only the supplier ones, not expenses
const SUP_CC = ['accounts3@expertcorporatesolutions.com'];
const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const fdate = (d: string) => { const m = /(\d\d)\/(\d\d)\/(\d{4})/.exec(d || ''); return m ? m[1] + '-' + MON[+m[2] - 1] + '-' + m[3] : (d || ''); };
const n2 = (n: number) => (+n || 0).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

const url = Deno.env.get('SUPABASE_URL')!;
const admin = createClient(url, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!);
const getDoc = async (col: string, id: string) => (await admin.from('docs').select('data').eq('col', col).eq('id', id).maybeSingle()).data?.data ?? null;

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors });
  try {
    // self-test (server key only): Gmail login check + a test mail to accounts@ itself
    const ck = req.headers.get('x-cron-key');
    if (ck) {
      const { data: s } = await admin.from('app_secrets').select('v').eq('k', 'mail_cron').maybeSingle();
      if (!s || s.v !== ck) return json({ error: 'Bad key' }, 401);
      if (!PASS) return json({ ready: false, error: 'ACCOUNTS_APP_PASSWORD not found' });
      const tr = nodemailer.createTransport({ host: 'smtp.gmail.com', port: 465, secure: true, auth: { user: FROM, pass: PASS } });
      await tr.verify();
      await tr.sendMail({ from: { name: 'Accounts Department - Expert Corporate Solutions', address: FROM }, to: [FROM], subject: 'ExpertOne – payment advice mail test', html: '<p>This is a test from ExpertOne. Payment advice mails are set up and will go from this ID.</p>' });
      return json({ ready: true, from: FROM, test: 'sent to ' + FROM });
    }
    const caller = createClient(url, Deno.env.get('SUPABASE_ANON_KEY')!, { global: { headers: { Authorization: req.headers.get('Authorization') ?? '' } } });
    const { data: { user } } = await caller.auth.getUser();
    if (!user) return json({ error: 'Not signed in' }, 401);
    const me = await getDoc('users', user.id);
    if (!me || me.active === false || me.prRole !== 'admin') return json({ error: 'Only the payment admin can send payment advice mails' }, 403);
    const body = await req.json();
    if (body.action === 'status') return json({ ready: !!PASS, from: FROM });
    if (!PASS) return json({ error: 'mail not set up (add ACCOUNTS_APP_PASSWORD in Supabase)' }, 400);

    const id = String(body.id || '');
    const exp = body.kind === 'exp';
    const { data: r } = await admin.from(exp ? 'pr_expenses' : 'pr_payments').select('*').eq('id', id).maybeSingle();
    if (!r) return json({ error: 'request not found' }, 404);
    if (r.status !== 'Paid' || !r.advice) return json({ error: 'request is not Paid with an advice' }, 400);
    const sentKey = id + '_' + String(r.advice.ref || '');
    const prev = await getDoc('advmail', sentKey);
    if (prev && !body.resend) return json({ ok: true, already: true });

    const u = r.requester_id ? await getDoc('users', r.requester_id) : null;
    const to = u && ok(u.email) ? String(u.email).trim() : '';
    if (!to) return json({ error: 'requester has no mail ID' }, 400);
    const m = u?.prManagerId ? await getDoc('users', u.prManagerId) : null;
    const cc = [...new Map([...(m && ok(m.email) ? [String(m.email).trim()] : []), ...(exp ? [] : FIXED_CC), ...SUP_CC]
      .filter((x) => x.toLowerCase() !== to.toLowerCase()).map((x) => [x.toLowerCase(), x])).values()];

    const a = r.advice, ben = a.ben || (exp ? r.paid_to : r.supplier) || '';
    const lines: [string, string][] = [['Amount', n2(a.amt)], ['Beneficiary Name', ben], ["Sender's Name", a.snd || ''], ['Transaction Date', fdate(a.dt)],
      ['Transaction Reference No.', a.ref || ''], ['Remarks', a.rem || ''], ['Transaction Status', a.st || '']];
    // what the payment is for: the full PO number when the request has a real one, else the purpose and the request number
    const po = String(r.po || '').trim(), realPo = /\d/.test(po) ? po : '', what = realPo || `${exp ? 'Expense' : (r.purpose || 'Payment')} (${id})`;
    const p = (t: string) => `<p style="margin:0 0 12px">${t}</p>`;
    const mkHtml = (HASPDF: boolean) => `<div style="font-family:Verdana,Arial,sans-serif;font-size:13px;color:#000">` + p(`Dear ${E(u.name || r.req_name || 'Sir/Madam')},`) +
      p(`The payment for your request <b>${E(what)}</b> has been released.`) +
      p(lines.map(([k, v]) => `${E(k)}: ${E(v)}`).join('<br>')) +
      (HASPDF ? p('The payment advice is attached.') : '') +
      `<p style="margin:0">Regards,<br>Accounts Department<br>Expert Corporate Solutions</p></div>`;
    // subject: the same PO number / purpose as the body
    const subject = `Payment Done – ${what} – ${ben} – ₹${n2(a.amt)}`;
    let pdf = String(body.pdf || ''), fname = String(body.filename || '');
    // no PDF sent with the call (a resend): use the advice PDF saved with the request in storage (pr-files/<kind>/<id>/…_advice_….pdf)
    if (!pdf) {
      const dir = (exp ? 'exp' : 'pay') + '/' + id;
      const { data: L } = await admin.storage.from('pr-files').list(dir, { limit: 100 });
      const f = (L || []).filter((x: any) => /_advice_/i.test(x.name)).sort((a: any, b: any) => String(b.name).localeCompare(String(a.name)))[0];
      if (f) { const { data: blob } = await admin.storage.from('pr-files').download(dir + '/' + f.name);
        if (blob) { const u = new Uint8Array(await blob.arrayBuffer()); let bin = ''; for (let i = 0; i < u.length; i += 32768) bin += String.fromCharCode(...u.subarray(i, i + 32768)); pdf = btoa(bin); fname = 'Payment Advice ' + id + '.pdf'; } }
    }
    const files = pdf ? [{ filename: (fname || ('Payment Advice ' + id + '.pdf')).slice(0, 150), content: pdf, encoding: 'base64', contentType: 'application/pdf' }] : [];
    if (files.length && files[0].content.length * 0.75 > 10 * 1024 * 1024) return json({ error: 'advice PDF too big' }, 400);

    const tr = nodemailer.createTransport({ host: 'smtp.gmail.com', port: 465, secure: true, auth: { user: FROM, pass: PASS } });
    await tr.sendMail({ from: { name: 'Accounts Department - Expert Corporate Solutions', address: FROM }, to: [to], cc, subject, html: mkHtml(files.length > 0), attachments: files });
    await admin.from('docs').upsert({ col: 'advmail', id: sentKey, data: { id, at: new Date().toISOString(), by: user.id, to, cc, subject, pdf: !!files.length, sends: ((prev && prev.sends) || (prev ? 1 : 0)) + 1, firstAt: (prev && (prev.firstAt || prev.at)) || new Date().toISOString() } });
    return json({ ok: true, to, cc, pdf: files.length > 0 });
  } catch (e) {
    return json({ error: String((e as Error).message ?? e) }, 500);
  }
});
