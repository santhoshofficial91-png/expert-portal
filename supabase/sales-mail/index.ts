import { createClient } from 'npm:@supabase/supabase-js@2';
import nodemailer from 'npm:nodemailer@6.9.14';
import { ImapFlow } from 'npm:imapflow@1.0.164';
import { simpleParser } from 'npm:mailparser@3.7.1';
import * as XLSX from 'npm:xlsx@0.18.5';

// Salesman outstanding mails (Santhosh, 11-12-2026). Customer Outstanding page → tick the invoices → two buttons:
//  - "Send mail" (mode 'out'): the ticked invoices to the area's sales person (To) and their manager (CC).
//    Body: one line per customer (invoices, pending, overdue); Excel: invoice-wise. No reminders.
//  - "Send mail – Salesman" (mode 'sales'): of the ticked invoices, two lists – already due, and falling due within the next 3 days (others are left out).
//    Body: one line per customer with the total of its invoices, under two headings; Excel: one file, two sheets, invoice-wise.
//    The sales person must reply to the mail (acknowledgement). Until a reply comes from the sales person (a To address), a reminder
//    goes in the same Gmail thread every day (Mon–Sat, from 10:00 IST) with the lists as on that day.
// One mail per sales person (all their ticked areas together). From finance@. CC: manager + accounts@, bala@, sam@ (compulsory).
// Threads are kept in docs 'salesmail' (Admin / Sub Admin read them on Send Payment Mail → Salesman mail).
// Called by the app (user JWT; Admin / Sub Admin) and by pg_cron every 30 minutes (x-cron-key) for reply checks and reminders.
const cors = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type, x-cron-key', 'Access-Control-Allow-Methods': 'POST, OPTIONS' };
const json = (b: unknown, s = 200) => new Response(JSON.stringify(b), { status: s, headers: { ...cors, 'Content-Type': 'application/json' } });
const okMail = (x: unknown) => /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(String(x || '').trim());
const esc = (s: unknown) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]!));
const MAIL_USER = Deno.env.get('GMAIL_USER') || 'finance@expertcorporatesolutions.com';
const MAIL_PASS = (Deno.env.get('GMAIL_APP_PASSWORD') || '').replace(/\s+/g, '');
const MUST_CC = ['accounts@expertcorporatesolutions.com', 'bala@expertcorporatesolutions.com', 'sam@expertcorporatesolutions.com'];
const url = Deno.env.get('SUPABASE_URL')!;
const admin = createClient(url, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!);
const IST = 330 * 60000;
const istNow = () => new Date(Date.now() + IST);
const TODAY = () => istNow().toISOString().slice(0, 10);
const dn = (s: string) => { const [y, m, d] = String(s).split('-').map(Number); return Math.floor(Date.UTC(y, m - 1, d) / 864e5); };
const addD = (s: string, n: number) => new Date((dn(s) + n) * 864e5).toISOString().slice(0, 10);
const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const fd = (d: string) => { const [y, m, dd] = String(d || '').split('-'); return y && m ? `${dd}-${MON[+m - 1]}-${y}` : String(d || ''); };
const n2 = (n: number) => (+n || 0).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const r2 = (n: number) => Math.round((+n || 0) * 100) / 100;
const uniq = (a: string[]) => [...new Map(a.filter(okMail).map((x) => [x.trim().toLowerCase(), x.trim()])).values()];
const all = async (col: string) => { const out: any[] = []; let last = ''; for (;;) { let q = admin.from('docs').select('id,data').eq('col', col).order('id').limit(1000); if (last) q = q.gt('id', last); const { data, error } = await q; if (error) throw new Error(col + ': ' + error.message); out.push(...(data || [])); if (!data || data.length < 1000) break; last = data[data.length - 1].id; } return out; };
const putDoc = (id: string, data: unknown) => admin.from('docs').upsert({ col: 'salesmail', id, data });
const getDoc = async (id: string) => (await admin.from('docs').select('data').eq('col', 'salesmail').eq('id', id).maybeSingle()).data?.data ?? null;
const when = (d: Date) => d.toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', weekday: 'short', day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', hour12: true });

/* ---------- who gets the mail: the active sales executives of each area, their managers in CC ---------- */
async function people() {
  const U = (await all('users')).map((r) => ({ ...r.data, id: r.id })).filter((u) => u.active !== false && (!Array.isArray(u.mods) || u.mods.includes('out')));
  return { U, byId: new Map(U.map((u) => [u.id, u])) };
}
// 11-12-2026 (Santhosh): the invoices ticked one by one on Customer Outstanding (not whole areas)
async function openRows(ids: string[]) {
  const out: any[] = [];
  for (let i = 0; i < ids.length; i += 200) { const { data, error } = await admin.from('docs').select('id,data').eq('col', 'entries').in('id', ids.slice(i, i + 200)); if (error) throw new Error(error.message); out.push(...(data || [])); }
  return out.map((r) => ({ ...r.data, id: r.id })).filter((e) => e.status !== 'Paid' && (+e.amount || 0) > 0);
}
// groups: one mail per set of sales persons (a person with invoices of several areas gets one mail)
async function plan(ids: string[], mode: string) {
  const { U, byId } = await people();
  const rows = await openRows(ids), today = TODAY(), till = addD(today, 3);
  const areas = [...new Set(rows.map((e) => String(e.sub || '')))];
  const G = new Map<string, any>(), skipped: string[] = [];
  if (rows.length < ids.length) skipped.push(`${ids.length - rows.length} ticked invoice(s) are already Paid or not found`);
  for (const a of areas) {
    const ex = U.filter((u) => u.role === 'Executive' && (u.subs || []).includes(a));
    if (!ex.length) { skipped.push(`${a}: no sales person has this area`); continue; }
    const noMail = ex.filter((u) => !okMail(u.email));
    if (noMail.length === ex.length) { skipped.push(`${a}: no mail ID for ${ex.map((u) => u.name).join(', ')} (add it in Users)`); continue; }
    const ok = ex.filter((u) => okMail(u.email)), key = ok.map((u) => u.id).sort().join('+');
    const g = G.get(key) || { key, execs: ok, areas: [] as string[] };
    g.areas.push(a); G.set(key, g);
  }
  const mails: any[] = [];
  for (const g of G.values()) {
    const R = rows.filter((e) => g.areas.includes(e.sub));
    const due = R.filter((e) => e.due && e.due <= today), up = R.filter((e) => e.due && e.due > today && e.due <= till);
    const later = R.length - due.length - up.length;
    if (mode === 'sales' && later > 0) skipped.push(`${g.areas.join(', ')}: ${later} ticked invoice(s) are not due within 3 days – left out of the salesman mail`);
    if (mode === 'sales' && !due.length && !up.length) { skipped.push(`${g.areas.join(', ')}: none of the ticked invoices is due or due in the next 3 days`); continue; }
    if (mode === 'out' && !R.length) { skipped.push(`${g.areas.join(', ')}: no open invoices`); continue; }
    const to = uniq(g.execs.map((u: any) => u.email));
    const mgr = [...new Set(g.execs.map((u: any) => u.managerId).filter(Boolean))].map((id) => byId.get(id as string)).filter((u: any) => u && okMail(u.email));
    const skip = new Set([...to, MAIL_USER].map((x) => x.toLowerCase()));
    const cc = uniq([...mgr.map((u: any) => u.email), ...MUST_CC]).filter((x) => !skip.has(x.toLowerCase()));
    mails.push({ key: g.key, execIds: g.execs.map((u: any) => u.id), names: g.execs.map((u: any) => u.name), mgrNames: mgr.map((u: any) => u.name), areas: g.areas, to, cc, rows: R, due, up });
  }
  return { mails, skipped, today };
}

/* ---------- mail body and Excel ---------- */
const TD = 'border:1px solid #bfc5cc;padding:5px 9px;font-family:Verdana,Arial,sans-serif;font-size:12px';
const TH = TD + ';background:#1f3a5f;color:#fff;font-weight:bold;text-align:left';
const byCust = (R: any[]) => {
  const M = new Map<string, any>();
  R.forEach((e) => { const k = String(e.party || '').trim(); const g = M.get(k) || { party: k, areas: new Set<string>(), n: 0, amt: 0, over: 0, first: '' }; g.areas.add(e.sub); g.n++; g.amt = r2(g.amt + (+e.amount || 0)); if (e.due && e.due < TODAY()) g.over = r2(g.over + (+e.amount || 0)); if (e.due && (!g.first || e.due < g.first)) g.first = e.due; M.set(k, g); });
  return [...M.values()].sort((a, b) => b.amt - a.amt);
};
function custTable(R: any[], kind: 'due' | 'up' | 'out') {
  if (!R.length) return `<p style="margin:0 0 14px;color:#555"><i>${kind === 'up' ? 'No invoice falls due in the next 3 days.' : kind === 'due' ? 'No invoice is due.' : 'No open invoices.'}</i></p>`;
  const L = byCust(R), tot = r2(L.reduce((a, g) => a + g.amt, 0)), totO = r2(L.reduce((a, g) => a + g.over, 0));
  const head = kind === 'out' ? `<th style="${TH}">#</th><th style="${TH}">Customer</th><th style="${TH}">Area</th><th style="${TH};text-align:right">Invoices</th><th style="${TH};text-align:right">Pending (Rs)</th><th style="${TH};text-align:right">Overdue (Rs)</th>`
    : `<th style="${TH}">#</th><th style="${TH}">Customer</th><th style="${TH}">Area</th><th style="${TH};text-align:right">Invoices</th>${kind === 'up' ? `<th style="${TH}">Due on</th>` : ''}<th style="${TH};text-align:right">${kind === 'up' ? 'Amount falling due (Rs)' : 'Total due (Rs)'}</th>`;
  const body = L.map((g, i) => `<tr><td style="${TD}">${i + 1}</td><td style="${TD}">${esc(g.party)}</td><td style="${TD}">${esc([...g.areas].join(', '))}</td><td style="${TD};text-align:right">${g.n}</td>${kind === 'up' ? `<td style="${TD};white-space:nowrap">${fd(g.first)}</td>` : ''}<td style="${TD};text-align:right">${n2(g.amt)}</td>${kind === 'out' ? `<td style="${TD};text-align:right">${g.over ? n2(g.over) : '-'}</td>` : ''}</tr>`).join('');
  const span = 3;
  const foot = `<tr><td style="${TD};font-weight:bold;text-align:right" colspan="${span}">Total (${L.length} customer${L.length === 1 ? '' : 's'})</td><td style="${TD};font-weight:bold;text-align:right">${R.length}</td>${kind === 'up' ? `<td style="${TD}"></td>` : ''}<td style="${TD};font-weight:bold;text-align:right">${n2(tot)}</td>${kind === 'out' ? `<td style="${TD};font-weight:bold;text-align:right">${n2(totO)}</td>` : ''}</tr>`;
  return `<table cellspacing="0" cellpadding="0" style="border-collapse:collapse;margin:0 0 16px">${'<tr>' + head + '</tr>'}${body}${foot}</table>`;
}
function mailHtml(m: any, mode: string, today: string, remN = 0) {
  const hi = `<p style="margin:0 0 12px">Hi ${esc(m.names.join(', '))},</p>`;
  const sign = `<p style="margin:16px 0 0">Best Regards,<br>Accounts Department<br>Expert Corporate Solutions</p>`;
  if (mode === 'out') return hi + `<p style="margin:0 0 12px">Please find below the customer outstanding of your area${m.areas.length > 1 ? 's' : ''} <b>${esc(m.areas.join(', '))}</b> as on <b>${fd(today)}</b>. The invoice-wise list is attached (Excel).</p>` + custTable(m.rows, 'out') + `<p style="margin:0">Please follow up with the customers for the payments.</p>` + sign;
  const rem = remN ? `<p style="margin:0 0 12px;color:#b42318"><b>Reminder ${remN}:</b> we have not received your reply to this mail yet. Please reply to acknowledge. The lists below are as on today.</p>` : '';
  return hi + rem + `<p style="margin:0 0 12px">Please find below the customer payments of your area${m.areas.length > 1 ? 's' : ''} <b>${esc(m.areas.join(', '))}</b> as on <b>${fd(today)}</b>: the invoices already due, and the invoices falling due within the next 3 days. Each customer's line is the total of its invoices; the invoice-wise list is attached (Excel, two sheets).</p>`
    + `<p style="margin:14px 0 6px;font-weight:bold;font-size:14px;color:#b42318">Due invoices</p>` + custTable(m.due, 'due')
    + `<p style="margin:14px 0 6px;font-weight:bold;font-size:14px;color:#1f3a5f">Upcoming due within 3 days</p>` + custTable(m.up, 'up')
    + `<p style="margin:0"><b>Please follow up with these customers and reply to this mail to acknowledge.</b> A reminder goes every day until your reply.</p>` + sign;
}
function excel(m: any, mode: string, today: string) {
  const wb = XLSX.utils.book_new();
  const sheet = (name: string, R: any[], up: boolean) => {
    const L = [...R].sort((a, b) => String(a.party).localeCompare(String(b.party)) || String(a.due || '').localeCompare(String(b.due || '')));
    const head = ['Area', 'Customer', 'Invoice No', 'Invoice Date', 'Due Date', up ? 'Days to due' : 'Overdue Days', up ? 'Amount falling due' : (mode === 'out' ? 'Pending Amount' : 'Due Amount'), 'Status', 'Expected Date'];
    const rows = L.map((e) => [e.sub, String(e.party || '').trim(), e.ref || '', fd(e.date), e.due ? fd(e.due) : '', e.due ? (up ? dn(e.due) - dn(today) : Math.max(0, dn(today) - dn(e.due))) : '', r2(+e.amount || 0), e.status || '', e.expectedDate ? fd(e.expectedDate) : '']);
    const ws = XLSX.utils.aoa_to_sheet([head, ...rows, ['', 'Total', `${L.length} invoice${L.length === 1 ? '' : 's'}`, '', '', '', r2(L.reduce((a, e) => a + (+e.amount || 0), 0)), '', '']]);
    ws['!cols'] = [14, 40, 16, 13, 13, 12, 18, 14, 13].map((w) => ({ wch: w }));
    for (let r = 1; r <= rows.length + 1; r++) { const c = ws[XLSX.utils.encode_cell({ r, c: 6 })]; if (c && typeof c.v === 'number') c.z = '#,##0.00'; }
    XLSX.utils.book_append_sheet(wb, ws, name);
  };
  if (mode === 'out') sheet('Outstanding', m.rows, false);
  else { sheet('Due', m.due, false); sheet('Due in 3 days', m.up, true); }
  const fn = (mode === 'out' ? 'Customer Outstanding ' : 'Due and Upcoming 3 days ') + m.areas.join(', ').replace(/[^\w ,&-]+/g, '-').slice(0, 80) + ' ' + fd(today) + '.xlsx';
  return { filename: fn, content: XLSX.write(wb, { type: 'base64', bookType: 'xlsx' }) as string };
}

/* ---------- send (new thread or reminder in the same thread) ---------- */
async function send(o: { t: any; id: string; to: string[]; cc: string[]; subject: string; html: string; file: { filename: string; content: string } }) {
  const t = o.t, now = new Date(), msgId = `<${crypto.randomUUID()}@expertone.org>`;
  const quoted = t?.lastHtml ? `<br><div class="gmail_quote"><div dir="ltr" class="gmail_attr">On ${esc(when(new Date(t.lastAt)))}, Accounts Department &lt;${esc(MAIL_USER)}&gt; wrote:<br></div><blockquote class="gmail_quote" style="margin:0px 0px 0px 0.8ex;border-left:1px solid rgb(204,204,204);padding-left:1ex">${t.lastHtml}</blockquote></div>` : '';
  const full = `<div dir="ltr"><div style="font-family:Verdana,Arial,sans-serif;font-size:13px;color:#000">${o.html}</div></div>${quoted}`;
  const refs: string[] = t?.refs ?? [];
  const tr = nodemailer.createTransport({ host: 'smtp.gmail.com', port: 465, secure: true, auth: { user: MAIL_USER, pass: MAIL_PASS } });
  await tr.sendMail({ from: { name: 'Accounts Department - Expert Corporate Solutions', address: MAIL_USER }, to: o.to, cc: o.cc.length ? o.cc : undefined,
    subject: t ? 'Re: ' + t.subject : o.subject, html: full, messageId: msgId, inReplyTo: t?.lastId || undefined, references: refs.length ? refs.join(' ') : undefined,
    attachments: [{ filename: o.file.filename, content: o.file.content, encoding: 'base64', contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }] });
  return { msgId, full, now };
}
const summary = (R: any[]) => ({ n: R.length, amt: r2(R.reduce((a, e) => a + (+e.amount || 0), 0)), cust: new Set(R.map((e) => String(e.party || '').trim())).size });

/* ---------- replies (Gmail IMAP): a reply from the sales person (a To address) = acknowledged; other replies are only shown ---------- */
const fresh = (txt: string) => {
  const L = String(txt || '').replace(/\r/g, '').split('\n'), out: string[] = [];
  for (const l of L) { if (/^\s*>/.test(l)) continue; if (/^\s*On .{5,200}wrote:\s*$/i.test(l) || /^\s*-{2,}\s*Original Message/i.test(l) || /^\s*From:\s.*@/i.test(l) || /^\s*_{10,}\s*$/.test(l)) break; out.push(l); }
  return out.join('\n').replace(/\n{3,}/g, '\n\n').trim().slice(0, 3000);
};
async function checkReplies(list: { id: string; t: any }[]) {
  if (!list.length || !MAIL_PASS) return 0;
  const cl = new ImapFlow({ host: 'imap.gmail.com', port: 993, secure: true, auth: { user: MAIL_USER, pass: MAIL_PASS }, logger: false }); cl.on('error', (e: any) => console.log('imap error', e && e.message));
  await cl.connect(); let found = 0;
  try {
    const boxes = await cl.list(); const box = boxes.find((b: any) => b.specialUse === '\\All')?.path || '[Gmail]/All Mail';
    const lock = await cl.getMailboxLock(box);
    try {
      for (const { id, t } of list) {
        const upd: any = { ...t, lastCheck: new Date().toISOString() };
        let thr = t.gmThread;
        if (!thr && (t.refs ?? []).length) { const u = await cl.search({ header: { 'message-id': t.refs[0] } }, { uid: true }); if (u && u.length) { for await (const m of cl.fetch(u.slice(-1), { threadId: true }, { uid: true })) thr = m.threadId; } }
        if (thr) {
          upd.gmThread = thr;
          const uids = await cl.search({ threadId: thr }, { uid: true });
          const since = new Date(Math.max(Date.parse(t.lastSeen || 0) || 0, Date.parse(t.startedAt || 0) || 0));
          const msgs: any[] = [];
          if (uids && uids.length) for await (const m of cl.fetch(uids, { envelope: true, internalDate: true, source: true }, { uid: true })) {
            const from = (m.envelope?.from?.[0]?.address || '').toLowerCase(), at = new Date(m.internalDate || m.envelope?.date || 0);
            if (!from || from === MAIL_USER.toLowerCase() || !(at > since)) continue;
            msgs.push({ at, from, name: m.envelope?.from?.[0]?.name || '', src: m.source });
          }
          msgs.sort((a, b) => a.at - b.at);
          const toSet = new Set((t.to || []).map((x: string) => x.toLowerCase()));
          for (const mm of msgs) {
            let text = ''; try { const pm: any = await simpleParser(mm.src); text = fresh(pm.text || String(pm.html || '').replace(/<[^>]+>/g, ' ')); } catch (_) { text = ''; }
            const who = mm.name ? `${mm.name} <${mm.from}>` : mm.from, sp = toSet.has(mm.from);
            upd.lastSeen = mm.at.toISOString();
            upd.replies = [...(upd.replies || []), { at: mm.at.toISOString(), from: who, text, salesPerson: sp }].slice(-15);
            if (sp && !upd.ackAt) { upd.ackAt = mm.at.toISOString(); upd.ackFrom = who; upd.ackText = text; }
            found++;
          }
        }
        await putDoc(id, upd);
      }
    } finally { lock.release(); }
  } finally { await cl.logout().catch(() => {}); }
  return found;
}
const notify = async (title: string, body: string) => {
  const { data } = await admin.from('docs').select('id,data').eq('col', 'users');
  const ids = (data ?? []).filter((r: any) => r.data && r.data.active !== false && (r.data.role === 'Admin' || r.data.role === 'Sub Admin')).map((r: any) => r.id);
  if (ids.length) await admin.from('portal_notes').insert({ sender: null, sender_name: 'Salesman mails', kind: 'event', title, body, audience: 'users', target: ids, link: 'out:mail' });
};

/* ---------- pg_cron: reply checks; one reminder a day (Mon–Sat, from 10:00 IST) until the sales person replies ---------- */
async function runCron() {
  const ths = (await all('salesmail')).map((r) => ({ id: r.id, t: r.data })).filter(({ t }) => t.kind === 'sales' && !t.closedAt && !t.ackAt);
  const nowMs = Date.now(), errs: string[] = [];
  const stale = ths.filter(({ t }) => !t.lastCheck || nowMs - Date.parse(t.lastCheck) > 20 * 60000);
  let replied = 0; try { replied = await checkReplies(stale); } catch (e) { errs.push('reply check: ' + (e as Error).message); }
  const ist = istNow(), today = TODAY(), mins = ist.getUTCHours() * 60 + ist.getUTCMinutes();
  let sent = 0;
  if (ist.getUTCDay() !== 0 && mins >= 600) {
    for (const { id } of ths) {
      const t = await getDoc(id);
      if (!t || t.closedAt || t.ackAt || t.lastDay === today) continue;
      try {
        const { mails } = await plan(t.ids || [], 'sales');
        const m = mails[0];
        if (!m) { await putDoc(id, { ...t, closedAt: new Date().toISOString(), closedWhy: 'Nothing due any more', lastDay: today }); continue; }
        const remN = (t.remCount || 0) + 1, to = t.to || m.to, cc = t.cc || m.cc;
        const r = await send({ t, id, to, cc, subject: t.subject, html: mailHtml({ ...m, names: t.names || m.names }, 'sales', today, remN), file: excel(m, 'sales', today) });
        await putDoc(id, { ...t, remCount: remN, count: (t.count || 1) + 1, refs: [...(t.refs || []), r.msgId].slice(-30), lastId: r.msgId, lastAt: r.now.toISOString(), lastHtml: r.full.length > 300000 ? '' : r.full, lastDay: today,
          log: [...(t.log || []), { at: r.now.toISOString(), by: 'auto', byName: 'Automatic', auto: true, rem: remN, due: summary(m.due), up: summary(m.up) }] });
        sent++;
      } catch (e) { errs.push((t.names || []).join(', ') + ': ' + (e as Error).message); await putDoc(id, { ...t, lastDay: today, autoErr: (e as Error).message }); }
    }
  }
  if (errs.length) await notify('Salesman mail reminders: some failed', errs.join(' · ').slice(0, 900));
  return { open: ths.length, checked: stale.length, replied, sent, errs };
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors });
  try {
    const ck = req.headers.get('x-cron-key');
    if (ck) {
      const { data: s } = await admin.from('app_secrets').select('v').eq('k', 'mail_cron').maybeSingle();
      if (!s || s.v !== ck) return json({ error: 'Bad key' }, 401);
      return json(await runCron());
    }
    const caller = createClient(url, Deno.env.get('SUPABASE_ANON_KEY')!, { global: { headers: { Authorization: req.headers.get('Authorization') ?? '' } } });
    const { data: { user } } = await caller.auth.getUser();
    if (!user) return json({ error: 'Not signed in' }, 401);
    const { data: ud } = await admin.from('docs').select('data').eq('col', 'users').eq('id', user.id).maybeSingle();
    const me = ud?.data; if (!me || me.active === false || !(me.role === 'Admin' || me.role === 'Sub Admin')) return json({ error: 'Only the Admin and Sub Admins can send these mails' }, 403);
    const body = await req.json();

    if (body.action === 'check') {
      const list = (await all('salesmail')).map((r) => ({ id: r.id, t: r.data })).filter(({ t }) => t.kind === 'sales' && !t.closedAt && !t.ackAt);
      return json({ ok: true, replied: await checkReplies(list) });
    }
    if (body.action === 'stop') {   // stop the reminders of one thread (kept as history, not deleted)
      const t = await getDoc(String(body.id || '')); if (!t) return json({ error: 'Not found' }, 404);
      await putDoc(String(body.id), { ...t, closedAt: new Date().toISOString(), closedWhy: 'Stopped by ' + (me.name || 'Admin'), closedBy: user.id });
      return json({ ok: true });
    }

    const mode = body.mode === 'sales' ? 'sales' : 'out';
    const ids = [...new Set((Array.isArray(body.ids) ? body.ids : []).map((x: unknown) => String(x)).filter(Boolean))].slice(0, 1000) as string[];
    if (!ids.length) return json({ error: 'Tick the invoices first' }, 400);
    const { mails, skipped, today } = await plan(ids, mode);
    const subj = (m: any) => (mode === 'sales' ? 'Payment Due & Upcoming Due (3 days) - ' : 'Customer Outstanding - ') + m.areas.join(', ') + ' - ' + fd(today);

    if (body.action === 'preview') return json({ ok: true, ready: !!MAIL_PASS, from: MAIL_USER, skipped, mails: mails.map((m) => ({ names: m.names, mgrNames: m.mgrNames, areas: m.areas, to: m.to, cc: m.cc, subject: subj(m), html: mailHtml(m, mode, today), due: summary(m.due), up: summary(m.up), all: summary(m.rows) })) });

    if (body.action !== 'send') return json({ error: 'Unknown action' }, 400);
    if (!MAIL_PASS) return json({ error: 'Mail is not set up' }, 400);
    const done: any[] = [], errs: string[] = [];
    const open = mode === 'sales' ? (await all('salesmail')).map((r) => ({ id: r.id, t: r.data })).filter(({ t }) => t.kind === 'sales' && !t.closedAt && !t.ackAt) : [];
    for (const m of mails) {
      try {
        const id = 'sm_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7), subject = subj(m);
        const r = await send({ t: null, id, to: m.to, cc: m.cc, subject, html: mailHtml(m, mode, today), file: excel(m, mode, today) });
        await putDoc(id, { kind: mode, ids: (mode === 'sales' ? [...m.due, ...m.up] : m.rows).map((e: any) => e.id), execIds: m.execIds, names: m.names, mgrNames: m.mgrNames, areas: m.areas, to: m.to, cc: m.cc, subject, count: 1, remCount: 0, refs: [r.msgId], lastId: r.msgId,
          lastAt: r.now.toISOString(), startedAt: r.now.toISOString(), lastHtml: r.full.length > 300000 ? '' : r.full, lastDay: today, by: user.id, byName: me.name || '', from: MAIL_USER,
          ...(mode === 'out' ? { closedAt: r.now.toISOString(), closedWhy: 'No reply needed (outstanding mail)' } : {}),
          log: [{ at: r.now.toISOString(), by: user.id, byName: me.name || '', auto: false, due: summary(m.due), up: summary(m.up), all: summary(m.rows) }] });
        // an older unanswered salesman mail to the same person stops: the new mail carries the lists of today
        for (const o of open.filter(({ t }) => [...(t.execIds || [])].sort().join('+') === [...m.execIds].sort().join('+')))
          await putDoc(o.id, { ...o.t, closedAt: r.now.toISOString(), closedWhy: 'A new salesman mail was sent' });
        done.push({ names: m.names, areas: m.areas, to: m.to });
      } catch (e) { errs.push(m.names.join(', ') + ': ' + (e as Error).message); }
    }
    await admin.from('docs').upsert({ col: 'activity', id: 'a_sm_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6), data: { at: new Date().toISOString(), by: user.id, byName: me.name || '', action: mode === 'sales' ? 'Salesman mail' : 'Outstanding mail to sales', detail: done.map((d) => d.names.join(', ') + ' (' + d.areas.join(', ') + ')').join(' · ') + (errs.length ? ' · failed: ' + errs.join('; ') : '') } });
    return json({ ok: !errs.length || done.length > 0, sent: done.length, done, skipped, errs });
  } catch (e) { return json({ error: (e as Error).message }, 500); }
});
