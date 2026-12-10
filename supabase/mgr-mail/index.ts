import { createClient } from 'npm:@supabase/supabase-js@2';
import nodemailer from 'npm:nodemailer@6.9.14';
import * as XLSX from 'npm:xlsx@0.18.5';

// Admin: invoice details to managers (sales manager of the customer's executive + purchase managers of the teams that bought the products).
// One call = one mail (one manager). From finance@; accounts@, bala@ and sam@ always in CC.
const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type, x-cron-key',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};
const json = (b: unknown, s = 200) => new Response(JSON.stringify(b), { status: s, headers: { ...cors, 'Content-Type': 'application/json' } });
const emails = (v: unknown) => (Array.isArray(v) ? v : String(v ?? '').split(/[,;\s]+/)).map((x) => String(x).trim()).filter((x) => /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(x));
const MAIL_USER = Deno.env.get('GMAIL_USER') || 'finance@expertcorporatesolutions.com';
const MAIL_PASS = (Deno.env.get('GMAIL_APP_PASSWORD') || '').replace(/\s+/g, '');
const MUST_CC = ['accounts@expertcorporatesolutions.com', 'bala@expertcorporatesolutions.com', 'sam@expertcorporatesolutions.com'];
const url = Deno.env.get('SUPABASE_URL')!;
const admin = createClient(url, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!);


/* ---------- Daily automatic run (pg_cron 11:00, 12:00, 13:00 IST, x-cron-key; attempt 3 = late check) ----------
   Invoices of a day go only when an invoice of a LATER date of the same company is already in the app: that proves the whole day
   was imported from Tally (Santhosh, 05-12-2026). So at 11:00 yesterday's invoices go if today's first invoice is in; if not,
   they go the next day. Only invoices / credit notes not mailed yet (no mgrMailed), last 10 days. Every day, Sunday too. */
// first automatic day: invoices of 04-12-2026 onwards (older ones are not sent automatically)
const AUTO_FROM = '2026-12-04';
const IST = 330 * 60000, todayIST = () => new Date(Date.now() + IST).toISOString().slice(0, 10);
const normName = (s: unknown) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
const mapKey = (s: unknown) => 'm_' + normName(s).replace(/ /g, '_').slice(0, 80);
const enqOf = (s: unknown) => { const t = String(s || '').replace(/\s+/g, ' ').trim(); let m = t.match(/(?:^|[\s\-–\/#_])(?:ENQ[\s\-:#]*)?(\d{3,6}(?:\s*-\s*[A-Za-z]{1,3})?)\s*[-–_]?\s*$/i); if (m && (/[\-–#_]|ENQ/i.test(t.slice(-16)) || /[A-Za-z]$/.test(m[1]))) return m[1].replace(/\s+/g, '').toUpperCase();
  m = t.match(/[A-Za-z](\d{4,6}-[A-Za-z]{1,2})\s*$/); return m ? m[1].toUpperCase() : ''; };
const enqBase = (e: unknown) => (String(e || '').match(/\d{3,6}/) || [''])[0];
const words = (s: unknown) => String(s || '').toUpperCase().replace(/[^A-Z0-9]+/g, ' ').split(' ').filter((w) => w.length >= 2 && !/^\d+$/.test(w));
const score = (a: unknown, b: unknown) => { const B = words(b); return words(a).filter((w) => B.some((x) => x === w || (w.length >= 3 && x.startsWith(w)) || (x.length >= 3 && w.startsWith(x)))).length; };
const SVC = /\b(TRANSPORT\w*|FREIGHT|COURIER|CARTAGE)\b/i;
// purchase teams: Rahul, Wasim → Vignesh Raja; Dhivya → Karthik; ECS Naveen, Excoso Naveen → Sundar (same as the app)
const PUR_MGRS = ['89bbf97c-2752-4ae5-887f-6d18ddfccc4f', '37d85ad3-4fc5-4a90-8a03-84eb757c4ed7', 'a944137d-44b1-4a74-8d7f-6aea12caf764'];
const PUR_TEAM: Record<string, string> = {'9aad3910-f110-4aac-ab9b-e73892b0f1a7':'a944137d-44b1-4a74-8d7f-6aea12caf764', '6155aa89-e653-420c-94f6-8a0cd3b1059b':'a944137d-44b1-4a74-8d7f-6aea12caf764', 'f36b5527-9503-4409-9aff-13cdb9c9bf23':'89bbf97c-2752-4ae5-887f-6d18ddfccc4f', '602202c5-af6d-42e2-98c7-dfc862bef600':'37d85ad3-4fc5-4a90-8a03-84eb757c4ed7', '3589e7b7-185f-4bc0-98f7-86171059f1db':'37d85ad3-4fc5-4a90-8a03-84eb757c4ed7'};
const n2 = (n: number) => (+n || 0).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const fd = (d: string) => { const [y, m, dd] = String(d || '').split('-'); return y && m ? `${dd}-${MON[+m - 1]}-${y}` : String(d || ''); };
const esc = (s: unknown) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]!));
const all = async (col: string, f?: (q: any) => any) => { const out: any[] = []; let last = ''; for (;;) { let q = admin.from('docs').select('id,data').eq('col', col).order('id').limit(1000); if (last) q = q.gt('id', last); if (f) q = f(q); const { data, error } = await q; if (error) throw new Error(col + ': ' + error.message); out.push(...(data || [])); if (!data || data.length < 1000) break; last = data[data.length - 1].id; } return out; };

const DOW = (d: string) => new Date(d + 'T00:00:00Z').getUTCDay();
const addD = (d: string, n: number) => new Date(Date.parse(d) + n * 864e5).toISOString().slice(0, 10);
// the invoice days mailed today: yesterday; on Monday Sunday and Saturday
const mailDays = (today: string) => { const y = addD(today, -1); return DOW(y) === 0 ? [y, addD(y, -1)] : [y]; };
async function runAuto(dry: boolean) {
  const today = todayIST(), from = new Date(Date.parse(today) - 10 * 864e5).toISOString().slice(0, 10);
  const SI = (await all('mat_si', (q) => q.gte('data->>date', from))).map((r) => ({ ...r.data, id: r.id, _m: 'si' }));
  const CN = (await all('mat_cn', (q) => q.gte('data->>date', from))).map((r) => ({ ...r.data, id: r.id, _m: 'cn' }));
  const co = (x: any) => x.co || 'E', maxD: Record<string, string> = {};
  SI.forEach((x) => { if (String(x.date) > (maxD[co(x)] || '')) maxD[co(x)] = String(x.date); });
  // a day is complete when its company already has an invoice of a later date; nothing of today goes
  // only Expert invoices go to the managers; Branditude never. Only yesterday's invoices (Saturday's too on Monday): an older invoice
  // entered late is not mailed automatically; the Admin sends it by hand if needed (Santhosh 10-12-2026)
  const T = mailDays(today);
  const due = [...SI, ...CN].filter((x) => co(x) === 'E' && !x.mgrMailed && T.includes(String(x.date)) && String(x.date) < (maxD[co(x)] || ''));
  if (!due.length) return { ok: true, sent: 0, note: 'nothing due', maxD };
  const U = (await all('users')).map((r) => ({ ...r.data, id: r.id })).filter((u) => u.active !== false), UB = new Map(U.map((u) => [u.id, u]));
  const CA = new Map((await all('cust_addr')).map((r) => [r.id, r.data]));
  const area = new Map<string, any>(); for (const col of ['billing', 'entries']) for (const r of await all(col)) { const x = r.data; if (!x || !x.sub) continue; const k = normName(x.party), o = area.get(k); if (!o || String(x.date || '') > String(o.date || '')) area.set(k, x); }
  const EM = (await all('enq_map')).map((r) => r.data);
  const PO = (await all('mat_po')).map((r) => r.data);
  const PR = new Map<string, string>(); const prAdd = (e0: unknown, n: unknown) => { const nm = String(n || '').trim(); if (!nm) return; String(e0 || '').toUpperCase().split(/[,;\/&]+|\s+AND\s+/).map((x) => x.replace(/\s+/g, '').replace(/^ENQ[-:]?/, '')).filter((x) => /^\d{3,6}(-?[A-Z]{1,2})?$/.test(x)).forEach((x) => { const e = x.replace(/^(\d+)([A-Z]+)$/, '$1-$2'); if (!PR.has(e)) PR.set(e, nm); if (!PR.has('B:' + enqBase(e))) PR.set('B:' + enqBase(e), nm); }); };
  ((await admin.from('pr_payments').select('enq,req_name').neq('enq', '').limit(5000)).data || []).forEach((r: any) => prAdd(r.enq, r.req_name));
  ((await admin.from('pr_po').select('enq,requester').neq('enq', '').limit(5000)).data || []).forEach((r: any) => prAdd(r.enq, r.requester));
  const PX = new Map<string, string>(); PO.forEach((po) => { const n = po.execName || UB.get(po.exec)?.name || ''; if (!n) return; (po.lines || []).forEach((l: any) => { const e = String(l.enq || enqOf(l.name) || po.enq || '').toUpperCase(); if (e && !PX.has(e)) PX.set(e, n); }); });
  const team = (party: string) => { const c = CA.get(mapKey(party)) || {}, e = area.get(normName(party)), ar = c.area || (e ? e.sub : '');
    const ex = c.exec || (c.area ? '' : e?.assignedTo) || U.find((u) => u.role === 'Executive' && (u.subs || []).includes(ar))?.id || ''; return c.mgr || UB.get(ex)?.managerId || ''; };
  const pexOf = (l: any) => { const nm = String(l.name || ''), e = String(l.enq || enqOf(nm) || '').toUpperCase(); if (!e) return '';
    let C = EM.filter((x) => x.enq === e); if (!C.length) C = EM.filter((x) => enqBase(x.enq) === enqBase(e));
    if (C.length) { const b = C.map((x) => [x, score(nm, x.product)] as [any, number]).sort((a, c) => c[1] - a[1])[0][0]; return (b.pp && UB.get(b.pp)?.name) || b.ppName || ''; }
    return PR.get(e) || PR.get('B:' + enqBase(e)) || PX.get(e) || ''; };
  const purMgr = (name: string) => { const k = normName(name); if (!k) return ''; const f = k.split(' ')[0]; const u = U.find((u) => normName(u.name) === k) || (U.filter((v) => normName(v.name).split(' ')[0] === f).length === 1 ? U.find((v) => normName(v.name).split(' ')[0] === f) : null);
    if (!u) return ''; if (PUR_MGRS.includes(u.id)) return u.id; const m = PUR_TEAM[u.id] || u.managerId || ''; return PUR_MGRS.includes(m) ? m : ''; };
  const G = new Map<string, any>(); const add = (mid: string, x: any) => { const u = UB.get(mid); if (!u) return; const g = G.get(mid) || G.set(mid, { u, inv: new Map() }).get(mid); g.inv.set(x._m + ':' + x.id, x); };
  for (const x of due) { const sm = team(x.party); if (sm) add(sm, x); for (const l of x.lines || []) { if (SVC.test(String(l.name || ''))) continue; const pm = purMgr(pexOf(l)); if (pm) add(pm, x); } }
  const tr = nodemailer.createTransport({ host: 'smtp.gmail.com', port: 465, secure: true, auth: { user: MAIL_USER, pass: MAIL_PASS } });
  const out: string[] = [], done = new Map<string, string[]>();
  for (const g of G.values()) {
    const to = emails(g.u.email); if (!to.length) { out.push('✗ ' + g.u.name + ': no mail ID'); continue; }
    const inv = [...g.inv.values()].sort((a, b) => String(a.date).localeCompare(String(b.date)) || String(a.no).localeCompare(String(b.no), undefined, { numeric: true }));
    const rows = (x: any) => (x.lines || []).map((l: any) => { const sg = x._m === 'cn' ? -1 : 1, q = +l.qty || 0, v = Math.round((+l.value || +l.taxable || +l.amount || q * (+l.rate || 0)) * 100) / 100; return { type: sg < 0 ? 'Credit note' : 'Invoice', date: x.date, no: x.no, party: x.party, name: l.name || '', qty: sg * q, unit: l.unit || '', rate: +l.rate || (q ? v / q : 0), value: sg * v }; });
    const td = 'style="border:1px solid #cfd4dc;padding:6px 8px"', tdr = 'style="border:1px solid #cfd4dc;padding:6px 8px;text-align:right"', th = 'style="border:1px solid #cfd4dc;padding:6px 8px;background:#eef1f6;text-align:left"';
    const body = inv.map((x, k) => { const R = rows(x), tot = R.reduce((a: number, r: any) => a + r.value, 0); return (k ? '<tr><td colspan="8" style="height:14px;border:0"></td></tr>' : '') + R.map((r: any) => `<tr${r.value < 0 ? ' style="color:#b42318"' : ''}><td ${td}>${r.type}</td><td ${td}>${fd(r.date)}</td><td ${td}>${esc(r.no)}</td><td ${td}>${esc(r.party)}</td><td ${td}>${esc(r.name)}</td><td ${tdr}>${r.qty} ${esc(r.unit)}</td><td ${tdr}>₹${n2(r.rate)}</td><td ${tdr}>₹${n2(r.value)}</td></tr>`).join('') + `<tr><td colspan="7" ${tdr}><b>Total ${esc(x.no)}</b></td><td ${tdr}><b>₹${n2(tot)}</b></td></tr>`; }).join('');
    const nI = inv.filter((x) => x._m !== 'cn').length, nC = inv.length - nI;
    const html = `<div style="font-family:Verdana,Arial,sans-serif;font-size:14px;color:#1d2433"><p>Dear ${esc(g.u.name)},</p><p>Please find below the details of ${nI} sales invoice${nI === 1 ? '' : 's'}${nC ? ` and ${nC} credit note${nC === 1 ? '' : 's'} (minus values)` : ''} of your team. The same details are attached as an Excel file.</p><table style="border-collapse:collapse;font-size:13px"><thead><tr><th ${th}>Type</th><th ${th}>Invoice date</th><th ${th}>Invoice no</th><th ${th}>Customer</th><th ${th}>Product</th><th ${th}>Qty</th><th ${th}>Basic rate / piece</th><th ${th}>Taxable value</th></tr></thead><tbody>${body}</tbody></table><p>Regards,<br>Accounts Department<br>Expert Corporate Solutions</p></div>`;
    const A: any[][] = [['Type', 'Invoice date', 'Invoice no', 'Customer', 'Product', 'Qty', 'Unit', 'Basic rate / piece', 'Taxable value']];
    inv.forEach((x, k) => { if (k) A.push([]); const R = rows(x); R.forEach((r: any) => A.push([r.type, fd(r.date), r.no, r.party, r.name, r.qty, r.unit, Math.round(r.rate * 100) / 100, r.value])); A.push(['', '', '', '', '', '', '', 'Total ' + x.no, Math.round(R.reduce((a: number, r: any) => a + r.value, 0) * 100) / 100]); });
    const ws = XLSX.utils.aoa_to_sheet(A); ws['!cols'] = [12, 12, 18, 34, 44, 8, 7, 16, 16].map((w) => ({ wch: w })); const wb = XLSX.utils.book_new(); XLSX.utils.book_append_sheet(wb, ws, 'Invoices');
    const d0 = fd(inv[0].date), d1 = fd(inv[inv.length - 1].date);
    const subject = `Invoice details – ${nI} invoice${nI === 1 ? '' : 's'}${nC ? ` + ${nC} credit note${nC === 1 ? '' : 's'}` : ''} (${d0}${d1 !== d0 ? ' to ' + d1 : ''})`;
    if (dry) { out.push('· ' + g.u.name + ' <' + to.join(',') + '>: ' + inv.map((x) => x.no).join(', ')); continue; }
    try { const skip = new Set([...to, MAIL_USER].map((x) => x.toLowerCase())); const cc = MUST_CC.filter((x) => !skip.has(x));
      await tr.sendMail({ from: { name: 'Accounts Department - Expert Corporate Solutions', address: MAIL_USER }, to, cc, subject, html, attachments: [{ filename: 'Invoice_details_' + today + '.xlsx', content: XLSX.write(wb, { bookType: 'xlsx', type: 'base64' }), encoding: 'base64' }] });
      out.push('✓ ' + g.u.name + ' (' + inv.length + ')'); inv.forEach((x) => { const k = x._m + ':' + x.id; (done.get(k) || done.set(k, []).get(k)!).push(g.u.name); });
    } catch (e) { out.push('✗ ' + g.u.name + ': ' + (e as Error).message); }
  }
  if (!dry) {
    for (const [k, names] of done) { const [m, id] = k.split(':'), col = m === 'cn' ? 'mat_cn' : 'mat_si'; const { data } = await admin.from('docs').select('data').eq('col', col).eq('id', id).maybeSingle(); const x = data?.data; if (!x) continue; const o = x.mgrMailed || {};
      await admin.from('docs').update({ data: { ...x, mgrMailed: { at: new Date().toISOString(), sends: (o.sends || 0) + 1, to: [...new Set([...(o.to || []), ...names])], auto: true } } }).eq('col', col).eq('id', id); }
    await admin.from('docs').upsert({ col: 'activity', id: 'a_mgr_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6), data: { at: new Date().toISOString(), by: 'auto', byName: 'Automatic', action: 'Sales', detail: 'Daily invoice details to managers: ' + (out.join(' · ') || 'no manager found') } });
  }
  return { ok: true, due: due.length, out };
}

/* Late check (Santhosh, 05-12-2026): the daily run is tried at 11:00, 12:00 and 13:00 IST. After the 3rd try (13:00), if invoices of
   an earlier day are still waiting (no later-dated invoice of that company imported from Tally), or no invoice at all is in for the last
   working day and today, the Admin gets a pop-up notification once that day. No alert on Sunday (Saturday's invoices go on Monday). */
async function lateCheck(dry: boolean) {
  const today = todayIST();
  if (DOW(today) === 0) return { alert: false, note: 'Sunday: no alert' };
  const from = addD(today, -10);
  const SI = (await all('mat_si', (q) => q.gte('data->>date', from))).map((r) => r.data);
  const CN = (await all('mat_cn', (q) => q.gte('data->>date', from))).map((r) => r.data);
  // waiting only because no later-dated invoice of that company is in yet (invoices with no manager found are not counted here)
  const mx: Record<string, string> = {}; SI.forEach((x) => { const c = x.co || 'E'; if (String(x.date) > (mx[c] || '')) mx[c] = String(x.date); });
  const T = mailDays(today);
  const held = [...SI, ...CN].filter((x) => (x.co || 'E') === 'E' && !x.mgrMailed && T.includes(String(x.date)) && String(x.date) >= (mx[x.co || 'E'] || ''));
  let lastWork = addD(today, -1); if (DOW(lastWork) === 0) lastWork = addD(lastWork, -1);
  const noImport = !SI.some((x) => (x.co || 'E') === 'E' && String(x.date) >= lastWork);
  if (!held.length && !noImport) return { alert: false };
  const days = [...new Set(held.map((x) => String(x.date)))].sort().map(fd);
  const coN = (c: string) => (c === 'B' ? 'Branditude' : 'Expert');
  const byCo = [...new Set(held.map((x) => x.co || 'E'))].map((c) => coN(c) + ': ' + held.filter((x) => (x.co || 'E') === c).length);
  const body = held.length
    ? `${held.length} invoice / credit note(s) dated ${days.join(', ')} are not yet mailed to the managers (${byCo.join(', ')}). They go only after an invoice of a later date is imported from Tally. Checked at 11:00, 12:00 and 13:00. They are not sent automatically after today (only yesterday's invoices go each day): send them by hand from Sales Invoice → Send to managers.`
    : `No sales invoice dated ${fd(lastWork)} or today is in the app yet, so the managers have not received yesterday's invoice details. Checked at 11:00, 12:00 and 13:00. Please import the invoices from Tally.`;
  const title = "Yesterday's invoices not shared to managers";
  const admins = (await all('users')).filter((r) => r.data && r.data.active !== false && r.data.role === 'Admin').map((r) => r.id);
  if (dry) return { alert: true, title, body, admins: admins.length };
  const dayStart = new Date(Date.parse(today + 'T00:00:00+05:30')).toISOString();
  const { data: ex } = await admin.from('portal_notes').select('id').eq('title', title).gte('created_at', dayStart).limit(1);
  if (ex && ex.length) return { alert: true, note: 'already sent today' };
  if (!admins.length) return { alert: true, note: 'no admin found' };
  const { error } = await admin.from('portal_notes').insert({ sender: null, sender_name: 'Automatic', kind: 'push', title, body, audience: 'users', target: admins, link: 'out:mat_si' });
  if (error) return { alert: true, error: error.message };
  await admin.from('docs').upsert({ col: 'activity', id: 'a_mgr_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6), data: { at: new Date().toISOString(), by: 'auto', byName: 'Automatic', action: 'Sales', detail: 'Admin alerted: ' + body } });
  return { alert: true, sent: true };
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors });
  try {
    const ck = req.headers.get('x-cron-key');
    if (ck) { const { data: k } = await admin.from('app_secrets').select('v').eq('k', 'mail_cron').maybeSingle(); if (!k || k.v !== ck) return json({ error: 'Bad key' }, 401);
      if (!MAIL_PASS) return json({ error: 'Mail is not set up' }, 503); const b = await req.json().catch(() => ({})); const dry = b.dry === true, res: any = await runAuto(dry);
      if (b.attempt === 3 || b.late === true) res.late = await lateCheck(dry);
      return json(res); }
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
