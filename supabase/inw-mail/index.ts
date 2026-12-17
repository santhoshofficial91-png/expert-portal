import { createClient } from 'npm:@supabase/supabase-js@2';
import nodemailer from 'npm:nodemailer@6.9.14';

// Inward Request → Stock Received mails (Santhosh 12-12-2026).
// "Save – Stock Received" only saves; the mails go 10 minutes later (pg_cron every minute, x-cron-key), or at once when
// someone ticks rows in Received Stock and presses Send mail (user JWT: Admin, Sub Admin, PO desk, inward team).
// Two mails, from saikaran@ (SAIKARAN_APP_PASSWORD; delivery@ only if it is not set):
//  1. Full mail – To the purchase executive who sent the request; CC their manager, jayaraj.scm@, bala@, sam@,
//     accounts@, accounts3@. No one from sales. Supplier, PO, ENQ, transport, received date, products, charges.
//  2. Sales mail – To the sales executive the stock is for; CC only their manager (Santhosh 12-12-2026: no one else).
//     Only the received date, ENQ, product, inward qty and received qty: no supplier name, no PO.
// Verdana. Sent time / recipients are saved on the request (mail).
const cors = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type, x-cron-key', 'Access-Control-Allow-Methods': 'POST, OPTIONS' };
const json = (b: unknown, s = 200) => new Response(JSON.stringify(b), { status: s, headers: { ...cors, 'Content-Type': 'application/json' } });
const E = (s: unknown) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]!));
const ok = (x: unknown) => /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(String(x || '').trim());
const low = (x: string) => String(x || '').trim().toLowerCase();
const SAI = 'saikaran@expertcorporatesolutions.com', SAI_PASS = (Deno.env.get('SAIKARAN_APP_PASSWORD') || '').replace(/\s+/g, '');
const DLV = 'delivery@expertcorporatesolutions.com', DLV_PASS = (Deno.env.get('DELIVERY_APP_PASSWORD') || '').replace(/\s+/g, '');
const TEAM = ['74d4815e-c232-48cd-9cea-dfaa56a21e48', 'db4498a1-51a1-460a-b24a-e58cfc0aa615'];   // Jayaraj, Saikaran
const PO_DESK = '964ec079-0dc3-4bb5-b24b-2988749362e0';
const MUST = ['accounts@expertcorporatesolutions.com', 'bala@expertcorporatesolutions.com', 'sam@expertcorporatesolutions.com'];
// jayaraj.scm@ in place of delivery@ (Santhosh 12-12-2026)
const JR = 'jayaraj.scm@expertcorporatesolutions.com';
const FULL_CC = [JR, ...MUST, 'accounts3@expertcorporatesolutions.com'];
const DELAY_MIN = 10;
const url = Deno.env.get('SUPABASE_URL')!;
const admin = createClient(url, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!);
const getDoc = async (col: string, id: string) => (await admin.from('docs').select('data').eq('col', col).eq('id', id).maybeSingle()).data?.data ?? null;
const putInw = async (id: string, patch: Record<string, unknown>) => { const cur = await getDoc('inw', id); if (cur) await admin.from('docs').update({ data: { ...cur, ...patch } }).eq('col', 'inw').eq('id', id); };
const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const fd = (d: string) => { const m = /^(\d{4})-(\d\d)-(\d\d)/.exec(d || ''); return m ? `${m[3]}-${MON[+m[2] - 1]}-${m[1]}` : (d || ''); };
const istDay = (iso: string) => new Date(Date.parse(iso || '') + 330 * 60000).toISOString().slice(0, 10);
const when = (iso: string) => new Date(iso || Date.now()).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', hour12: true });
const r2 = (n: number) => Math.round((+n || 0) * 100) / 100;
const uniq = (a: string[], skip: string[]) => { const s = new Set(skip.map(low)); return [...new Map(a.filter((x) => ok(x) && !s.has(low(x))).map((x) => [low(x), x.trim()])).values()]; };
const mailOf = (u: any) => u && u.active !== false && ok(u.email) ? String(u.email).trim() : '';
const TD = 'border:1px solid #bfc5cc;padding:5px 9px;font-family:Verdana,Arial,sans-serif;font-size:12px', TH = TD + ';background:#1f3a5f;color:#fff;text-align:left';
const table = (head: string[], rows: string[][], right: number[]) => `<table cellspacing="0" cellpadding="0" style="border-collapse:collapse;margin:0 0 14px"><tr>${head.map((h, i) => `<th style="${TH}${right.includes(i) ? ';text-align:right' : ''}">${h}</th>`).join('')}</tr>` +
  rows.map((r) => `<tr>${r.map((c, i) => `<td style="${TD}${right.includes(i) ? ';text-align:right' : ''}">${c}</td>`).join('')}</tr>`).join('') + '</table>';

/* 3. Inward request raised (Santhosh 16-12-2026): as soon as the purchase executive sends an inward request, a mail goes
   To saikaran@, CC the executive's manager, bala@, sam@, divakar@, accounts@, accounts3@ (Hariharan) (Santhosh 16-12-2026),
   and jayaraj.scm@ (Saikaran's manager: on every mail to Saikaran, 12-12-2026). From the executive's own mail ID when its Gmail app password is in Supabase
   (secret MAIL_PASS_<name before @, capitals, letters and digits only>, e.g. karthikm@ → MAIL_PASS_KARTHIKM); until then from
   accounts3@ with the executive in CC and as Reply-To. The LR copy (if uploaded) is attached. Saved on the request as reqMail. */
const ACC3 = 'accounts3@expertcorporatesolutions.com', ACC3_PASS = (Deno.env.get('ACCOUNTS3_APP_PASSWORD') || '').replace(/\s+/g, '');
const REQ_START = '2026-12-16T09:30:00Z';   // requests raised before this got no mail and are not mailed now
// the executive's Gmail app password: secret MAIL_PASS_RAHUL or RAHUL_APP_PASSWORD (name before @, capitals) – either name works
const secOf = (mail: string) => { const k = String(mail || '').split('@')[0].toUpperCase().replace(/[^A-Z0-9]/g, ''); const all = Object.keys(Deno.env.toObject()), more = all.filter((n) => k.length >= 3 && n.toUpperCase().replace(/[^A-Z0-9]/g, '').includes(k) && /PASS|APP|GMAIL/i.test(n)).sort();   // e.g. "Rahul_Gmail APP"
  for (const n of ['MAIL_PASS_' + k, k + '_APP_PASSWORD', ...more]) { const v = (Deno.env.get(n) || '').replace(/\s+/g, ''); if (v) return { n, v }; } return { n: '', v: '' }; };
const passOf = (mail: string) => secOf(mail).v;
const prodOf = (L: any[]) => L.length === 1 ? String(L[0].name || '').replace(/\s*-\s*\d{4,6}(-[A-Z])?\s*$/i, '').trim().slice(0, 45) : 'Multi products';
const enqOf = (r: any) => r.enq || [...new Set(((r.lines || []) as any[]).map((l) => l.enq).filter(Boolean))].join(', ');
const reqSubj = (r: any) => `Inward Request – ${r.no} – ${r.poNo} – ${prodOf(r.lines || [])}${enqOf(r) ? ' – ENQ ' + enqOf(r) : ''}`;
const reqMsgId = (id: string) => `<inw-req-${String(id).replace(/[^A-Za-z0-9_-]/g, '')}@expertcorporatesolutions.com>`;
async function sendReq(id: string, by: string, auto: boolean) {
  const r = await getDoc('inw', id);
  if (!r) throw new Error('Inward request not found');
  if (r.reqMail?.at) return { already: true, ...r.reqMail };
  const ex = r.by ? await getDoc('users', r.by) : null, mg = (r.mgr || ex?.managerId) ? await getDoc('users', r.mgr || ex.managerId) : null;
  const se = r.salesEx ? await getDoc('users', r.salesEx) : null, sm = (r.salesMgr || se?.managerId) ? await getDoc('users', r.salesMgr || se.managerId) : null;
  const exMail = mailOf(ex), own = exMail ? passOf(exMail) : '';
  const [from, pass] = own ? [exMail, own] : [ACC3, ACC3_PASS];
  if (!pass) throw new Error('Mail not set up: add ACCOUNTS3_APP_PASSWORD (or the executive\'s MAIL_PASS_…) in Supabase');
  const to = [SAI];
  const cc = uniq([mailOf(mg), ...(own ? [] : [exMail]), 'bala@expertcorporatesolutions.com', 'sam@expertcorporatesolutions.com', 'divakar@expertcorporatesolutions.com', 'accounts@expertcorporatesolutions.com', ACC3, JR], [...to, from]);
  const L = (r.lines || []) as any[], enq = r.enq || [...new Set(L.map((l) => l.enq).filter(Boolean))].join(', '), cust = String(r.customer || '').trim() || '-';
  const prodS = L.length === 1 ? String(L[0].name || '').replace(/\s*-\s*\d{4,6}(-[A-Z])?\s*$/i, '').trim().slice(0, 45) : 'Multi products';
  const kv = [['Inward request', r.no], ['Request date', fd(r.date)], ['PO number', r.poNo], ['Supplier', r.supName], ['From → To', `${r.from || ''} → ${r.to || ''}`],
    [r.mode === 'Courier' ? 'Courier' : 'Transporter', r.carrier], [r.mode === 'Courier' ? 'Docket / LR number' : 'LR number', r.lrNo], ['LR date', r.lrDate ? fd(r.lrDate) : ''], ['Driver / contact mobile', r.mobile],
    ['Sales executive', se?.name || ''], ['Requested by', ex?.name || ''], ['Remarks', r.remarks]].filter(([, v]) => String(v || '').trim());
  const html = `<div style="font-family:Verdana,Arial,sans-serif;font-size:13px;color:#000"><p style="margin:0 0 12px">Dear Saikaran,</p>` +
    `<p style="margin:0 0 12px">Please find the inward request below. The stock is on the way; kindly receive it and update the portal (Inward Request → In Transit → Receive).</p>` +
    `<p style="margin:0 0 12px">${kv.map(([k, v]) => `${E(k)}: <b>${E(v)}</b>`).join('<br>')}</p>` +
    table(['ENQ', 'Customer', 'Product', 'Inward qty', 'Master cartons'], L.map((l) => [E(l.enq || '-'), E(l.cust || cust), E(l.name), `<b>${E(l.qty)}</b> ${E(l.unit || '')}`, E(l.ctn || '-')]), [3, 4]) +
    `<p style="margin:0">Regards,<br>${E(ex?.name || 'Purchase Team')}<br>Purchase Team<br>Expert Corporate Solutions</p></div>`;
  const att: any[] = [];
  for (const f of (r.files || []).slice(0, 3)) { const q = await admin.storage.from('pr-files').download('inw/' + id + '/' + f); if (!q.error && q.data) att.push({ filename: String(f).replace(/^[0-9a-z]{6,12}_/, ''), content: new Uint8Array(await q.data.arrayBuffer()) }); }
  const tr = nodemailer.createTransport({ host: 'smtp.gmail.com', port: 465, secure: true, auth: { user: from, pass } });
  const subject = reqSubj(r), replyTo = own ? '' : exMail;
  const info = await tr.sendMail({ from: { name: (own ? (ex?.name || 'Purchase') : 'Purchase Team') + ' - Expert Corporate Solutions', address: from }, to, cc, replyTo: replyTo || undefined,
    messageId: reqMsgId(id), subject, html, attachments: att });
  // saved so the Stock Received mail can go as a reply-all on this same mail (Santhosh 17-12-2026)
  const reqMail = { at: new Date().toISOString(), from, to, cc, replyTo, subject, msgId: String(info?.messageId || reqMsgId(id)), by, auto, files: att.length };
  await putInw(id, { reqMail });
  return reqMail;
}

async function sendOne(id: string, by: string, auto: boolean) {
  const r = await getDoc('inw', id);
  if (!r) throw new Error('Inward request not found');
  if (r.status !== 'Received') throw new Error('The stock is not marked received yet');
  const [from, pass] = SAI_PASS ? [SAI, SAI_PASS] : [DLV, DLV_PASS];
  if (!pass) throw new Error('Mail not set up: add SAIKARAN_APP_PASSWORD in Supabase');
  const ex = r.by ? await getDoc('users', r.by) : null, mg = ex?.managerId ? await getDoc('users', ex.managerId) : null;
  const se = r.salesEx ? await getDoc('users', r.salesEx) : null, sm = se?.managerId ? await getDoc('users', se.managerId) : null;
  const L = (r.lines || []) as any[], rc = r.rcv || {}, rcvBy = rc.by ? await getDoc('users', rc.by) : null, rd = when(rc.at), rdd = fd(istDay(rc.at));
  const enq = r.enq || [...new Set(L.map((l) => l.enq).filter(Boolean))].join(', ');
  const cust = String(r.customer || '').trim() || '-';
  // subject: one product → its name (short); more → "Multi products" (Santhosh 12-12-2026)
  const prodS = L.length === 1 ? String(L[0].name || '').replace(/\s*-\s*\d{4,6}(-[A-Z])?\s*$/i, '').trim().slice(0, 45) : 'Multi products';
  const tr = nodemailer.createTransport({ host: 'smtp.gmail.com', port: 465, secure: true, auth: { user: from, pass } });
  const fromN = { name: from === SAI ? 'Saikaran - Expert Corporate Solutions' : 'Delivery Team - Expert Corporate Solutions', address: from };
  const sign = `<p style="margin:0">Regards,<br>Saikaran<br>Inward / Delivery Team<br>Expert Corporate Solutions</p></div>`;

  // 1. full mail – purchase side
  /* Santhosh 17-12-2026: the Stock Received mail goes as a REPLY-ALL on the inward request mail (same thread): To the one who
     sent the request (the executive, or accounts3@ → the executive it was sent for), CC everyone on that mail plus the usual list. */
  const RQ = r.reqMail && r.reqMail.at ? r.reqMail : null;
  const to1 = uniq([RQ ? (RQ.replyTo || (low(RQ.from) === low(ACC3) ? mailOf(ex) : RQ.from)) : '', mailOf(ex) || mailOf(mg)], [from]).slice(0, 1);
  if (!to1.length) throw new Error('No mail ID for the executive who sent the request (add it in Users)');
  const cc1 = uniq([...(RQ ? [RQ.from, ...(RQ.to || []), ...(RQ.cc || [])] : []), mailOf(mg), ...FULL_CC], [...to1, from]);
  const thr = RQ ? { inReplyTo: RQ.msgId || reqMsgId(id), references: [RQ.msgId || reqMsgId(id)], subject: 'Re: ' + (RQ.subject || reqSubj(r)) } : null;
  // damaged / short / excess per product, typed at receiving (14-12-2026); older receipts: from received vs inward qty
  const Q = (l: any) => l.shortQty != null ? { d: r2(l.dmgQty), s: r2(l.shortQty), x: r2(l.excessQty) } : { d: 0, s: Math.max(0, r2(l.qty - l.rcvQty)), x: Math.max(0, r2(l.rcvQty - l.qty)) };
  const short = L.filter((l) => { const q = Q(l); return q.d || q.s || q.x; });
  const ch = rc.charges || {}, chL = [['door', 'To Pay charges'], ['transport', 'Transport charges'], ['other', 'Other charges']].filter(([k]) => +ch[k] > 0);
  const kv = [['PO number', r.poNo], ['Inward request', r.no], ['From → To', `${r.from || ''} → ${r.to || ''}`],
    [r.mode === 'Courier' ? 'Courier' : 'Transporter', r.carrier], ['LR number', r.lrNo], ['LR date', r.lrDate ? fd(r.lrDate) : ''], ['Sales executive', se?.name || ''], ['Received by', rcvBy?.name || ''],
    ...(rc.qc ? [['QC', rc.qc === 'Checked' ? 'QC checked' : 'QC not checked'], ['QC remarks', rc.qcRemarks]] : [['Remarks', rc.remarks]]), ...chL.map(([k, lab]) => [lab, 'Rs ' + (+ch[k]).toLocaleString('en-IN', { minimumFractionDigits: 2 })])].filter(([, v]) => String(v || '').trim());
  const html1 = `<div style="font-family:Verdana,Arial,sans-serif;font-size:13px;color:#000"><p style="margin:0 0 12px">Dear ${E(ex?.name || 'Team')},</p>` +
    `<p style="margin:0 0 12px">${RQ ? `The stock for this inward request (${E(r.no)}) has been received on <b>${E(rd)}</b>.` : 'The stock below has been received.'}${short.length ? ' <b style="color:#b42318">Some products are damaged, short or excess – please check.</b>' : ''}${(rc.photos || []).length ? ` ${(rc.photos || []).length} photo(s) of the stock are in the portal (Inward Request → Received Stock).` : ''}</p>` +
    `<p style="margin:0 0 12px">${kv.map(([k, v]) => `${E(k)}: <b>${E(v)}</b>`).join('<br>')}</p>` +
    table(['Received date', 'ENQ', 'Supplier', 'Customer', 'Product', 'Inward request qty', 'Received qty', 'Damaged qty', 'Short qty', 'Excess qty', 'Master cartons'], L.map((l) => { const q = Q(l), red = (v: number) => v ? `<b style="color:#b42318">${E(v)}</b>` : '-';
      return [E(rdd), E(l.enq || '-'), E(r.supName), E(l.cust || cust), E(l.name), `${E(l.qty)} ${E(l.unit || '')}`, `<b>${E(l.rcvQty)}</b> ${E(l.unit || '')}`, red(q.d), red(q.s), red(q.x), E(l.ctn || '-')]; }), [5, 6, 7, 8, 9, 10]) + sign;
  await tr.sendMail({ from: fromN, to: to1, cc: cc1, html: html1, ...(thr || { subject: `Stock Received – ${r.no} – ${r.poNo} – ${prodS}${enq ? ' – ENQ ' + enq : ''}` }) });

  // 2. sales mail – only date, ENQ, product, inward qty, received qty (no supplier, no PO)
  let sales: any = null;
  const to2 = [mailOf(se)].filter(Boolean);
  if (to2.length && !to1.map(low).includes(low(to2[0]))) {
    const cc2 = uniq([mailOf(sm)], [...to2, from]);
    const html2 = `<div style="font-family:Verdana,Arial,sans-serif;font-size:13px;color:#000"><p style="margin:0 0 12px">Dear ${E(se?.name || 'Team')},</p>` +
      `<p style="margin:0 0 12px">The stock below for your enquiry has been received at our office on <b>${E(rd)}</b>.</p>` +
      table(['Received date', 'ENQ', 'Customer', 'Product', 'Inward request qty', 'Received qty'], L.map((l) => [E(rdd), E(l.enq || '-'), E(l.cust || cust), E(l.name), `${E(l.qty)} ${E(l.unit || '')}`, `<b>${E(l.rcvQty)}</b> ${E(l.unit || '')}`]), [4, 5]) + sign;
    await tr.sendMail({ from: fromN, to: to2, cc: cc2, subject: `Stock Received – ENQ ${enq || '-'} – ${prodS} – ${rdd}`, html: html2 });
    sales = { to: to2, cc: cc2 };
  }
  const cur = await getDoc('inw', id), at = new Date().toISOString();
  await putInw(id, { mail: { at, from, to: to1, cc: cc1, reply: !!thr, sales, by, auto, sends: ((cur?.mail?.sends as number) || 0) + 1 } });
  return { from, to: to1, cc: cc1, sales };
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors });
  try {
    const ck = req.headers.get('x-cron-key');
    if (ck) {   // pg_cron: mails of stock received 10 minutes ago or more, not mailed yet (3 tries)
      const { data: s } = await admin.from('app_secrets').select('v').eq('k', 'mail_cron').maybeSingle();
      if (!s || s.v !== ck) return json({ error: 'Bad key' }, 401);
      const cb = await req.clone().json().catch(() => ({}));
      if (cb.action === 'senderCheck') {   // is an executive's own mail ID ready? (secret found + Gmail login works; nothing is sent)
        const sc = secOf(String(cb.email || '')); if (!sc.v) return json({ email: cb.email, secret: null, ok: false, names: Object.keys(Deno.env.toObject()).filter((n) => /PASS|APP|GMAIL/i.test(n)) });   // secret names only, never values
        try { await nodemailer.createTransport({ host: 'smtp.gmail.com', port: 465, secure: true, auth: { user: String(cb.email), pass: sc.v } }).verify(); return json({ email: cb.email, secret: sc.n, ok: true }); }
        catch (e) { return json({ email: cb.email, secret: sc.n, ok: false, err: String((e as Error).message).slice(0, 200) }); }
      }
      const { data } = await admin.from('docs').select('id,data').eq('col', 'inw').eq('data->>status', 'Received');
      const due = (data || []).filter((x: any) => { const d = x.data || {}, m = d.mail || {}; return !m.at && (m.tries || 0) < 3 && d.rcv?.at && Date.now() - Date.parse(d.rcv.at) >= DELAY_MIN * 60000; });
      const out: any[] = [];
      // inward request mails the app could not send at once (2 minutes or older, 3 tries)
      const { data: rq } = await admin.from('docs').select('id,data').eq('col', 'inw').gte('data->>at', REQ_START);
      for (const x of (rq || []).filter((x: any) => { const d = x.data || {}, m = d.reqMail || {}; return !m.at && (m.tries || 0) < 3 && d.status !== 'Cancelled' && Date.now() - Date.parse(d.at || 0) >= 2 * 60000; })) {
        try { await sendReq(x.id, 'auto', true); out.push({ id: x.id, req: true, ok: true }); }
        catch (e) { const m = (x.data.reqMail || {}); await putInw(x.id, { reqMail: { ...m, err: String((e as Error).message), tries: (m.tries || 0) + 1, errAt: new Date().toISOString() } }); out.push({ id: x.id, req: true, err: String((e as Error).message) }); }
      }
      for (const x of due) {
        try { await sendOne(x.id, 'auto', true); out.push({ id: x.id, ok: true }); }
        catch (e) { const m = (x.data.mail || {}); await putInw(x.id, { mail: { ...m, err: String((e as Error).message), tries: (m.tries || 0) + 1, errAt: new Date().toISOString() } }); out.push({ id: x.id, err: String((e as Error).message) }); }
      }
      return json({ checked: (data || []).length, sent: out });
    }
    const caller = createClient(url, Deno.env.get('SUPABASE_ANON_KEY')!, { global: { headers: { Authorization: req.headers.get('Authorization') ?? '' } } });
    const { data: { user } } = await caller.auth.getUser();
    if (!user) return json({ error: 'Not signed in' }, 401);
    const me = await getDoc('users', user.id);
    const body0 = await req.clone().json().catch(() => ({}));
    if (body0.action === 'req') {   // the purchase executive's app, right after sending the inward request
      const r = body0.id ? await getDoc('inw', String(body0.id)) : null;
      if (!r) return json({ error: 'Inward request not found' }, 404);
      if (!me || me.active === false || !(r.by === user.id || me.role === 'Admin' || me.role === 'Sub Admin' || user.id === PO_DESK)) return json({ error: 'Not allowed' }, 403);
      try { return json({ ok: true, ...(await sendReq(String(body0.id), user.id, false)) }); }
      catch (e) { const m = r.reqMail || {}; await putInw(String(body0.id), { reqMail: { ...m, err: String((e as Error).message), tries: (m.tries || 0) + 1, errAt: new Date().toISOString() } }); return json({ error: String((e as Error).message) }, 500); }
    }
    if (!me || me.active === false || !(me.role === 'Admin' || me.role === 'Sub Admin' || TEAM.includes(user.id) || user.id === PO_DESK)) return json({ error: 'Not allowed to send this mail' }, 403);
    const body = await req.json().catch(() => ({}));
    const ids = [...new Set([...(Array.isArray(body.ids) ? body.ids : []), ...(body.id ? [body.id] : [])].map(String))].slice(0, 50);
    if (!ids.length) return json({ error: 'Tick the rows first' }, 400);
    const done: any[] = [], errs: string[] = [];
    for (const id of ids) { try { done.push({ id, ...(await sendOne(id, user.id, false)) }); } catch (e) { errs.push(id + ': ' + (e as Error).message); } }
    return json({ ok: !errs.length, done, errs, ...(done[0] || {}) });
  } catch (e) { return json({ error: String((e as Error).message ?? e) }, 500); }
});
