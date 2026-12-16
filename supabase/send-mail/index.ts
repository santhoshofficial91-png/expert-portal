import { createClient } from 'npm:@supabase/supabase-js@2';
import nodemailer from 'npm:nodemailer@6.9.14';
import { ImapFlow } from 'npm:imapflow@1.0.164';
import { simpleParser } from 'npm:mailparser@3.7.1';

// Payment mail service.
// One thread = one customer (or one person of a customer) + the invoices of its first mail. Later mails go into the same Gmail thread (Reply All).
// Called by the app (user JWT) or by pg_cron every 5 minutes (x-cron-key) for automatic mails and reply checks.
const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type, x-cron-key',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};
const json = (b: unknown, s = 200) => new Response(JSON.stringify(b), { status: s, headers: { ...cors, 'Content-Type': 'application/json' } });
const pkey = (p: string) => String(p || '').trim().toLowerCase().replace(/[^a-z0-9]+/g, '_').slice(0, 120);
const emails = (v: unknown) => (Array.isArray(v) ? v : String(v ?? '').split(/[,;\s]+/)).map((x) => String(x).trim()).filter((x) => /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(x));
const esc = (s: string) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]!));

const MAIL_USER = Deno.env.get('GMAIL_USER') || 'finance@expertcorporatesolutions.com';
const MAIL_PASS = (Deno.env.get('GMAIL_APP_PASSWORD') || '').replace(/\s+/g, '');
// From ID per thread (Santhosh 16-12-2026): finance@ by default; accounts@ can be picked for a new thread, and then finance@ is in CC.
// Every later mail of that thread (automatic, reply) goes from the same ID, and its replies are read from that mailbox.
const ACC_USER = 'accounts@expertcorporatesolutions.com';
const ACC_PASS = (Deno.env.get('ACCOUNTS_APP_PASSWORD') || '').replace(/\s+/g, '');
type Snd = { key: 'finance' | 'accounts'; user: string; pass: string };
const SND: Record<string, Snd> = { finance: { key: 'finance', user: MAIL_USER, pass: MAIL_PASS }, accounts: { key: 'accounts', user: ACC_USER, pass: ACC_PASS } };
const sndOf = (t: any, pick?: string): Snd => t ? (String(t.from || '').toLowerCase() === ACC_USER ? SND.accounts : SND.finance) : (pick === 'accounts' ? SND.accounts : SND.finance);
// every mail from the team: accounts@ and bala@ are always in CC (left out only when they are the sender or already in To)
const MUST_CC = ['accounts@expertcorporatesolutions.com', 'bala@expertcorporatesolutions.com'];
const withMust = (to: string[], cc: string[], from: string) => { const skip = new Set([...to, from].map((x) => x.toLowerCase())); return [...new Map([...cc, ...MUST_CC].filter((x) => !skip.has(x.toLowerCase())).map((x) => [x.toLowerCase(), x])).values()]; };
const IST = 330 * 60000;
const istNow = () => new Date(Date.now() + IST);
const TODAY = () => istNow().toISOString().slice(0, 10);
const dn = (s: string) => { const [y, m, d] = s.split('-').map(Number); return Math.floor(Date.UTC(y, m - 1, d) / 864e5); };

// the customer's PO no / date from our Tally sales invoice (Buyer's Order No.), added to each row (Santhosh 09-12-2026)
const poSplit = (s: any, fb: any, invDate: any) => { const t = String(s || '').replace(/\s+/g, ' ').trim(); if (!t) return {po:'', poDate:''}; const m = t.match(/^(.*?)[\s,;(]*\b(?:dt|dtd|dated|date)\b[\s.:-]*(\d{1,2})[.\/-](\d{1,2})[.\/-](\d{2,4})/i); if (m){ const y = m[4].length === 2 ? '20' + m[4] : m[4]; return {po:m[1].replace(/[\s,;:(-]+$/, '').trim() || t, poDate:`${y}-${m[3].padStart(2, '0')}-${m[2].padStart(2, '0')}`}; } return {po:t, poDate:fb && fb !== invDate ? fb : ''}; };
const GST_ST: Record<string, string> = {'01':'Jammu and Kashmir','02':'Himachal Pradesh','03':'Punjab','04':'Chandigarh','05':'Uttarakhand','06':'Haryana','07':'Delhi','08':'Rajasthan','09':'Uttar Pradesh','10':'Bihar','11':'Sikkim','12':'Arunachal Pradesh','13':'Nagaland','14':'Manipur','15':'Mizoram','16':'Tripura','17':'Meghalaya','18':'Assam','19':'West Bengal','20':'Jharkhand','21':'Odisha','22':'Chhattisgarh','23':'Madhya Pradesh','24':'Gujarat','26':'Dadra and Nagar Haveli and Daman and Diu','27':'Maharashtra','29':'Karnataka','30':'Goa','31':'Lakshadweep','32':'Kerala','33':'Tamil Nadu','34':'Puducherry','35':'Andaman and Nicobar Islands','36':'Telangana','37':'Andhra Pradesh','38':'Ladakh'};
// grp: a customer-group thread (several state ledgers, 16-12-2026) – each row also gets its State (buyer state of our Tally invoice, else from its GST no)
async function poRows(rows: any[], grp = false) { const refs = [...new Set(rows.map((e: any) => String(e.ref || '').trim()).filter(Boolean))]; if (!refs.length) return rows;
  const { data } = await admin.from('docs').select('data').eq('col', 'mat_si').in('data->>no', refs); const m = new Map((data || []).map((r: any) => [String(r.data.no).trim().toUpperCase(), r.data]));
  return rows.map((e: any) => { const x: any = m.get(String(e.ref || '').trim().toUpperCase()); if (!x) return grp ? { ...e, st: '—' } : e; const xi = x.xi || {}; const st = grp ? (xi.state || GST_ST[String(x.gstin || (xi.ship || {}).gstin || '').slice(0, 2)] || '—') : undefined; return { ...e, ...poSplit(xi.orderNo || xi.refNo || '', xi.orderDate || '', x.date), ...(grp ? { st } : {}) }; }); }

/* ---------- mail body: same as supabase/mailtpl.js (the app preview) ---------- */
function mailBody(party: string, rows: any[], kind: string, remN: number, today: string): string {
  const E = (s: any) => String(s == null ? '' : s).replace(/[&<>"]/g, (c: string) => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'} as any)[c]);
  const M3 = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
  const DS = (s: any) => { if (!s) return '—'; const [y, m, d] = s.split('-'); return d + '-' + M3[+m - 1] + '-' + y.slice(2); };
  const DN = (s: string) => { const [y, m, d] = s.split('-').map(Number); return Math.floor(Date.UTC(y, m - 1, d) / 864e5); };
  const N2 = (n: number) => (n || 0).toLocaleString('en-IN', {minimumFractionDigits:2, maximumFractionDigits:2});
  const RS = (n: number) => '₹' + Math.trunc(n || 0).toLocaleString('en-IN');
  const T = DN(today), od = (e: any) => e.due ? T - DN(e.due) : null, left = (e: any) => e.due ? DN(e.due) - T : null;
  const total = rows.reduce((a: number, e: any) => a + (e.amount || 0), 0), over = rows.some((e: any) => e.due && e.due < today);
  if (kind === 'out' && !over) kind = 'fu';
  if (kind === 'fu' && over) kind = 'rem';
  if (kind === 'ack' && over) kind = 'rem';
  const td = 'border:1px solid #000;padding:5px 10px;';
  const th = (t: string, x?: string) => `<th style="${td}font-weight:normal;text-align:center${x || ''}">${t}</th>`;
  const lastCol = (kind === 'inv' || kind === 'ack') ? '' : (over ? 'Overdue (days)' : 'Due in (days)');
  const cell = (e: any) => (kind === 'inv' || kind === 'ack') ? '' : `<td style="${td}text-align:center">${!e.due ? '—' : over ? ((od(e) as number) > 0 ? od(e) : '—') : (left(e) === 0 ? 'Today' : left(e))}</td>`;
  const hasSt = rows.some((e: any) => e.st), cols = ((kind === 'inv' || kind === 'ack') ? 6 : 7) + (hasSt ? 1 : 0);   // State column: customer group mails (16-12-2026)
  const body = rows.map((e: any) => `<tr><td style="${td}text-align:center">${DS(e.date)}</td><td style="${td}text-align:center">${E(e.ref || '—')}</td>${hasSt ? `<td style="${td}text-align:center">${E(e.st || '—')}</td>` : ''}<td style="${td}text-align:center">${E(e.po || '')}</td><td style="${td}text-align:center">${e.poDate ? DS(e.poDate) : ''}</td><td style="${td}text-align:right">${N2(e.amount)}</td><td style="${td}text-align:center">${DS(e.due)}</td>${cell(e)}</tr>`).join('');
  const tot = rows.length > 1 ? `<tr><td style="${td}font-weight:bold" colspan="${hasSt ? 5 : 4}">Total</td><td style="${td}text-align:right;font-weight:bold">${N2(total)}</td><td style="${td}" colspan="${cols - 5 - (hasSt ? 1 : 0)}"></td></tr>` : '';
  const table = `<table style="border-collapse:collapse;font-family:Verdana,Arial,sans-serif;font-size:13px;margin:10px 0"><tr><td colspan="${cols}" style="${td}text-align:center;font-weight:bold">${E(party)}</td></tr><tr>${th('Date')}${th('Inv Num')}${hasSt ? th('State') : ''}${th('PO No')}${th('PO Date')}${th((kind === 'inv' || kind === 'ack') ? 'Amount' : 'Pending Amt')}${th('Due Date')}${lastCol ? th(lastCol, ';font-style:italic') : ''}</tr>${body}${tot}</table>`;
  const p = (t: string) => `<p style="margin:0 0 12px">${t}</p>`;
  const sign = (kind === 'inv' ? p('Thank you for your business.') : p('Thank you for your cooperation.')) + `<p style="margin:0">Best Regards,<br>Accounts Department<br>Expert Corporate Solutions</p>`;
  const inv = rows.length > 1 ? 'invoices' : 'invoice', are = rows.length > 1 ? 'are' : 'is';
  const odDays = rows.map(od).filter((x: any) => x > 0) as number[], maxOd = odDays.length ? Math.max(...odDays) : 0;
  const dd = rows.map(left).filter((x: any) => x != null) as number[], dmin = dd.length ? Math.min(...dd) : null;
  if (kind === 'inv') return p('Dear Sir/Madam,') + p(`Please find attached our ${inv} for your reference. Kindly account the same in your books.`) + table +
    p('Kindly arrange the payment on or before the due date as per the agreed payment terms.') + sign;
  if (kind === 'ack') return (remN ? `<div style="text-align:center;font-weight:bold;font-size:15px;margin:0 0 12px">${remN <= 5 ? 'Follow-up ' + remN : 'Reminder ' + (remN - 5)}</div>` : '') + p('Dear Sir/Madam,') +
    // polite requests, no questions (Santhosh, 06-12-2026)
    p('Greetings from Expert Corporate Solutions.') +
    p(`We have supplied the material against the ${inv} listed below, and the invoice ${rows.length > 1 ? 'copies have' : 'copy has'} been shared with you for your reference.`) + table +
    p(`We kindly request you to acknowledge the receipt of the above ${inv} and confirm that ${rows.length > 1 ? 'they have' : 'it has'} been accounted in your books.`) +
    p(`We also request you to kindly arrange the payment of ${RS(total)} on or before the due date, as per the agreed payment terms.`) +
    p(`In case ${rows.length > 1 ? 'these invoices are' : 'this invoice is'} handled by another person or team at your end, we request you to kindly share their email ID, so that we may coordinate with them directly.`) +
    p('Your acknowledgement at your earliest convenience would be greatly appreciated.') +
    p('Thank you for your continued support and cooperation.') + `<p style="margin:0">Best Regards,<br>Accounts Department<br>Expert Corporate Solutions</p>`;
  // overdue reminder: polite but asks for immediate release; no date question, no "other person" line (Santhosh, 06-12-2026)
  if (kind === 'rem') return `<div style="text-align:center;font-weight:bold;font-size:15px;margin:0 0 12px">Reminder ${remN || 1}</div>` + p('Dear Sir/Madam,') +
    p('Greetings from Expert Corporate Solutions.') +
    p(`This is a kind reminder that the payment against the ${inv} listed below has crossed the due date, as per the agreed payment terms.`) + table +
    p(`As the due date has already passed, we kindly request you to release the overdue payment of ${RS(total)} immediately.`) +
    p('In case the payment has already been released, we request you to kindly share the payment details (UTR number and date), so that we may reconcile the same at our end.') +
    p('We look forward to your prompt support in this regard.') +
    p('Thank you for your continued cooperation.') + `<p style="margin:0">Best Regards,<br>Accounts Department<br>Expert Corporate Solutions</p>`;
  if (kind === 'out') return p('Dear Sir/Madam,') + p(`This is a gentle reminder regarding the outstanding ${inv} below, which ${are} still pending for payment.`) + table +
    p(`The payment of ${RS(total)} is currently overdue by ${odDays.length > 1 && new Set(odDays).size > 1 ? 'up to ' : ''}${maxOd} days against the agreed payment terms.`) +
    p('We kindly request you to check the status and arrange for the payment release at the earliest. Also, please share the confirmed payment release date so that we can update our records accordingly.') + sign;
  // payment follow-up before the due date: polite requests, asks for the payment release date (Santhosh, 06-12-2026)
  return `<div style="text-align:center;font-weight:bold;font-size:15px;margin:0 0 12px">Payment Follow-up</div>` + p('Dear Sir/Madam,') +
    p('Greetings from Expert Corporate Solutions.') +
    p(`This is a gentle reminder that the payment against the ${inv} listed below will become due ${dmin === 0 ? 'today' : dmin == null ? 'soon' : 'in ' + dmin + ' day' + (dmin === 1 ? '' : 's')}, as per the agreed payment terms.`) + table +
    p(`We kindly request you to arrange the payment of ${RS(total)} on or before the ${rows.length > 1 ? 'respective due dates' : 'due date'}, as per the agreed payment terms.`) +
    p('We also request you to kindly share the expected date of payment release, so that we may update our records accordingly.') +
    p('In case the payment is handled by another person or team at your end, we request you to kindly share their email ID, so that we may coordinate with them directly.') +
    p('Your confirmation at your earliest convenience would be greatly appreciated.') +
    p('Thank you for your continued support and cooperation.') + `<p style="margin:0">Best Regards,<br>Accounts Department<br>Expert Corporate Solutions</p>`;
}
// Same rule as the app: after the due date Reminder N; invoice / acknowledgement threads not yet acknowledged and with the due date
// more than 7 days away get acknowledgement mail N (Follow-up 1–5, then Reminder 1, 2 …); else a payment follow-up.
function nextKind(t: any, rows: any[], today: string): any {
  if (!t) return null;
  const over = rows.some((e: any) => e.due && e.due < today);
  if (over) return {kind:'rem', remN:(t.remCount != null ? t.remCount : Math.max(0, (t.count || 1) - 1)) + 1};
  const T = dn(today), dd = rows.filter((e: any) => e.due).map((e: any) => dn(e.due) - T), dmin = dd.length ? Math.min(...dd) : null;
  if ((t.type === 'inv' || t.type === 'ack') && !t.ackAt && (dmin == null || dmin > 7)) return {kind:'ack', remN:(t.ackCount || 0) + 1};
  return {kind:'fu', remN:0};
}
const ackGap = (t: any) => (!t.ackCount && t.type === 'inv') ? 2 : 1;
const ackLabel = (n: number) => n <= 5 ? 'Follow-up ' + n : 'Reminder ' + (n - 5);

/* ---------- helpers ---------- */
const url = Deno.env.get('SUPABASE_URL')!;
const admin = createClient(url, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!);
const getDoc = async (col: string, id: string) => (await admin.from('docs').select('data').eq('col', col).eq('id', id).maybeSingle()).data?.data ?? null;
const putDoc = (col: string, id: string, data: unknown) => admin.from('docs').upsert({ col, id, data });
async function threadRows(t: any) {
  const P: string[] = (t.parties || []).length ? t.parties : [t.party];   // a customer-group thread covers all its ledgers
  const { data } = await admin.from('docs').select('id,data').eq('col', 'entries').in('data->>party', P);
  return (data ?? []).map((r: any) => ({ ...r.data, id: r.id })).filter((e: any) => (t.ids ?? []).includes(e.id) || (!(t.ids ?? []).length && (t.invs ?? []).includes(e.ref)));
}
const when = (d: Date) => d.toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', weekday: 'short', day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', hour12: true });

async function sendInThread(o: { parties?: string[]; snd?: string; as?: string; t: any; id: string; party: string; to: string[]; cc: string[]; html: string; n: number; inv: string[]; ids: string[]; amount: number; by: string; byName: string; auto?: boolean; kind?: string; type?: string; contactId?: string; contactName?: string; files?: { filename: string; content: string; contentType?: string }[] }) {
  // o.as: one manual reply from another ID (Santhosh 16-12-2026); the thread keeps its own From for the automatic mails
  const t = o.t, now = new Date(), S = o.as && SND[o.as] ? SND[o.as] : sndOf(t, o.snd);
  if (!S.pass) throw new Error('Mail is not set up for ' + S.user + ' (Supabase secret ' + (S.key === 'accounts' ? 'ACCOUNTS_APP_PASSWORD' : 'GMAIL_APP_PASSWORD') + ').');
  o.cc = withMust(o.to, S.key === 'accounts' ? [...o.cc, MAIL_USER] : (t && sndOf(t).key === 'accounts' ? [...o.cc, ACC_USER] : o.cc), S.user);
  const firstSubject = (o.type === 'inv' ? 'Invoice - ' : o.type === 'ack' ? 'Invoice Acknowledgement - ' : 'Payment Reminder - ') + o.party + (o.inv.length ? ' - ' + o.inv[0] + (o.inv.length > 1 ? ' & ' + (o.inv.length - 1) + ' more' : '') : '');
  const baseSubject = t ? String(t.subject).replace(/^Re: /, '') : firstSubject;
  const msgId = `<${crypto.randomUUID()}@expertone.org>`;
  // earlier mail quoted the way Gmail's own Reply All does it (gmail_quote), so Gmail folds it behind the "…" button
  const quoted = t?.lastHtml ? `<br><div class="gmail_quote"><div dir="ltr" class="gmail_attr">On ${esc(when(new Date(t.lastAt)))}, Accounts Department &lt;${esc(S.user)}&gt; wrote:<br></div><blockquote class="gmail_quote" style="margin:0px 0px 0px 0.8ex;border-left:1px solid rgb(204,204,204);padding-left:1ex">${t.lastHtml}</blockquote></div>` : '';
  const full = `<div dir="ltr"><div style="font-family:Verdana,Arial,sans-serif;font-size:13px;color:#000">${o.html}</div></div>${quoted}`;
  const refs: string[] = t?.refs ?? [];
  const tr = nodemailer.createTransport({ host: 'smtp.gmail.com', port: 465, secure: true, auth: { user: S.user, pass: S.pass } });
  await tr.sendMail({
    from: { name: 'Accounts Department - Expert Corporate Solutions', address: S.user },
    to: o.to, cc: o.cc.length ? o.cc : undefined, subject: t ? 'Re: ' + baseSubject : baseSubject, html: full, messageId: msgId,
    inReplyTo: t?.lastId || undefined, references: refs.length ? refs.join(' ') : undefined,
    attachments: (o.files ?? []).map((f) => ({ filename: f.filename, content: f.content, encoding: 'base64', contentType: f.contentType || undefined })),
  });
  const log = [...(t?.log ?? []), { n: o.n, at: now.toISOString(), by: o.by, byName: o.byName, inv: o.inv, amount: o.amount, to: o.to, cc: o.cc, auto: !!o.auto, kind: o.kind, files: (o.files ?? []).map((f) => f.filename) }];
  const nt = { ...(t ?? {}), party: o.party, subject: baseSubject, count: (t?.count ?? 0) + 1, refs: [...refs, msgId].slice(-30), lastId: msgId, lastAt: now.toISOString(),
    lastHtml: full.length > 300000 ? o.html : full, to: o.to, cc: o.cc, log, startedAt: t?.startedAt ?? now.toISOString(), from: o.as ? (t ? sndOf(t).user : SND[o.snd || 'finance'].user) : S.user, accUsed: !!(t?.accUsed) || S.key === 'accounts',
    contactId: t ? (t.contactId ?? '') : (o.contactId || ''), contactName: t ? (t.contactName ?? 'Main contact') : (o.contactName || 'Main contact'),
    ids: t?.ids ?? o.ids, invs: t?.invs ?? o.inv, parties: t?.parties ?? (o.parties || []), type: t ? (t.type ?? 'out') : (o.type || o.kind || 'out'),
    remCount: (t ? (t.remCount ?? Math.max(0, (t.count ?? 1) - 1)) : 0) + (o.kind === 'rem' ? 1 : 0), ackCount: (t?.ackCount ?? 0) + (t && o.kind === 'ack' ? 1 : 0), lastDay: TODAY() };
  const { error } = await putDoc('mailthread', o.id, nt);
  if (error) throw new Error('Mail sent, but saving failed: ' + error.message);
  return nt;
}

/* ---------- reply check through Gmail IMAP ----------
   Santhosh, 06-12-2026: a reply stops the mails only when it completes what the mail asked for.
   - Invoice / acknowledgement mails: the customer says the invoice is received / accounted / booked → acknowledged.
   - Follow-up, outstanding, reminder: the customer gives a payment date ("15th", "next week") or says it is paid → stopped.
   - The customer asks us something (event date, PO copy, revised invoice …) → mails stopped, Admin + Sub Admins notified;
     they answer from the app (or Gmail); the mails start again only when restarted by hand (14-12-2026).
   - 14-12-2026: any other reply (paid, date, "under process", forwarded, "will check" …) → mails stop until restarted by hand. A new mail ID of the customer's own domain
     in their reply (To / CC / From) is added to the CC of the next mails.
   Every new customer message is read once (lastSeen) by Gemini; its short summary is kept on the thread (lastReply). */
const OUR = /@(expertcorporatesolutions\.com|expertone\.org|branditude\.in)$/i;
const FREE = /@(gmail|yahoo|outlook|hotmail|rediffmail|live|icloud)\./i;
const GKEY = Deno.env.get('GEMINI_API_KEY') || '';
const GMODELS = (Deno.env.get('GEMINI_MODEL') || 'gemini-3.5-flash-lite,gemini-3.6-flash,gemini-3.8-flash').split(',').map((x) => x.trim()).filter(Boolean);
// only the new text of a reply: cut the quoted earlier mail
const fresh = (txt: string) => {
  const L = String(txt || '').replace(/\r/g, '').split('\n'), out: string[] = [];
  for (const l of L) {
    if (/^\s*>/.test(l)) continue;
    if (/^\s*On .{5,200}wrote:\s*$/i.test(l) || /^\s*-{2,}\s*Original Message/i.test(l) || /^\s*From:\s.*@/i.test(l) || /^\s*_{10,}\s*$/.test(l)) break;
    out.push(l);
  }
  return out.join('\n').replace(/\n{3,}/g, '\n\n').trim().slice(0, 4000);
};
async function classify(purpose: 'ack' | 'pay', text: string, subject: string, today: string) {
  if (!GKEY) return { result: 'other', payDate: '', paid: false, summary: 'Reply not read (GEMINI_API_KEY missing)', err: true };
  const ask = purpose === 'ack'
    ? 'We (Expert Corporate Solutions, accounts team) mailed our customer an invoice and asked them to confirm the invoice is received and accounted (booked) in their books.'
    : 'We (Expert Corporate Solutions, accounts team) mailed our customer about an invoice payment that is due or overdue and asked for the payment date.';
  const prompt = `${ask}\nToday is ${today}. Below is the new text of the customer's reply (earlier mails removed). Subject: ${subject}\n---\n${text}\n---\n` +
    `Classify the reply:\n- "done": ${purpose === 'ack' ? 'they clearly say the invoice is received AND accounted / booked / processed / entered in their system (or they already paid)' : 'they clearly say the payment is done / released / processed (UTR etc.)'}.\n` +
    `- "pay_date": they commit to a payment date or period (e.g. "15th", "next week", "by month end", "this Friday"). Put that date as YYYY-MM-DD in payDate (for a period, its last day).\n` +
    `- "question": they ask US for something or something is missing from our side (event date, PO copy, revised invoice, delivery proof, GST details, a correction …).\n` +
    `- "other": anything else (forwarded to a colleague, "will check", "noted", out-of-office, thanks, unclear).\n` +
    `paid: true only if they say the payment is already made / released.\n` +
    `summary: one short English line (max 15 words) of what they said.`;
  const schema = { type: 'OBJECT', properties: { result: { type: 'STRING', enum: ['done', 'pay_date', 'question', 'other'] }, payDate: { type: 'STRING' }, paid: { type: 'BOOLEAN' }, summary: { type: 'STRING' } }, required: ['result', 'summary'] };
  for (const m of GMODELS) {
    try {
      const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${m}:generateContent?key=${GKEY}`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: prompt }] }], generationConfig: { temperature: 0, responseMimeType: 'application/json', responseSchema: schema } }), signal: AbortSignal.timeout(25000) });
      if (!r.ok) continue;
      const j = await r.json(); const x = JSON.parse(j?.candidates?.[0]?.content?.parts?.[0]?.text || '{}');
      if (x.result) return { result: String(x.result), payDate: /^\d{4}-\d\d-\d\d$/.test(x.payDate || '') ? x.payDate : '', paid: x.paid === true, summary: String(x.summary || '').slice(0, 160) };
    } catch (_) { /* next model */ }
  }
  return { result: 'other', payDate: '', paid: false, summary: 'Reply could not be read automatically – please check it', err: true };
}
async function notifyTeam(title: string, body: string) {
  const { data } = await admin.from('docs').select('id,data').eq('col', 'users');
  const ids = (data ?? []).filter((r: any) => r.data && r.data.active !== false && (r.data.role === 'Admin' || r.data.role === 'Sub Admin')).map((r: any) => r.id);
  // two checks can run at the same moment (5-minute job + "Check replies now"): one notice per thread and title in 12 hours
  const { data: ex } = await admin.from('portal_notes').select('id').eq('title', title).gte('created_at', new Date(Date.now() - 12 * 3600e3).toISOString()).limit(1);
  if (ex && ex.length) return;
  if (ids.length) await admin.from('portal_notes').insert({ sender: null, sender_name: 'Payment mails', kind: 'event', title, body, audience: 'users', target: ids, link: 'out:mail' });
}
// 16-12-2026: a thread can send one mail from accounts@ (its first mail or a reply) and the rest from finance@ – such a thread
// (accUsed) is read in the accounts@ mailbox too, so a reply sent only to accounts@ is still seen.
async function checkReplies(list: { id: string; t: any }[]) {
  let n = 0;
  for (const S of [SND.finance, SND.accounts]) {
    let L = list.filter((x) => sndOf(x.t).key === S.key || (S.key === 'accounts' && x.t.accUsed));
    if (S.key === 'accounts') L = await Promise.all(L.map(async (x) => ({ id: x.id, t: (await getDoc('mailthread', x.id)) || x.t })));
    if (L.length && S.pass) n += await checkRepliesIn(S, L);
  }
  return n;
}
async function checkRepliesIn(S: Snd, list: { id: string; t: any }[]) {
  const MAIL_USER = S.user;
  const cl = new ImapFlow({ host: 'imap.gmail.com', port: 993, secure: true, auth: { user: S.user, pass: S.pass }, logger: false });
  await cl.connect();
  let found = 0;
  try {
    const boxes = await cl.list();
    const all = boxes.find((b: any) => b.specialUse === '\\All')?.path || '[Gmail]/All Mail';
    const lock = await cl.getMailboxLock(all);
    try {
      for (const { id, t } of list) {
        const gk = sndOf(t).key === S.key ? 'gmThread' : 'gmThread_' + S.key;   // Gmail thread ids differ per mailbox
        let thr = t[gk];
        if (!thr && (t.refs ?? []).length) {
          const uids = await cl.search({ header: { 'message-id': t.refs[0] } }, { uid: true });
          if (uids && uids.length) { for await (const m of cl.fetch(uids.slice(-1), { threadId: true }, { uid: true })) thr = m.threadId; }
        }
        let upd: any = { ...t, lastCheck: new Date().toISOString() };
        if (thr) {
          upd[gk] = thr;
          const uids = await cl.search({ threadId: thr }, { uid: true });
          const since = new Date(Math.max(Date.parse(t.lastSeen || 0) || 0, Date.parse(t.startedAt || 0) || 0, Date.parse(t.repliedAt || 0) || 0));
          const msgs: any[] = [];
          if (uids && uids.length) {
            for await (const m of cl.fetch(uids, { envelope: true, internalDate: true, source: true }, { uid: true })) {
              const fromA = (m.envelope?.from?.[0]?.address || '').toLowerCase();
              const at = new Date(m.internalDate || m.envelope?.date || 0);
              if (!fromA || fromA === MAIL_USER.toLowerCase() || !(at > since)) continue;
              msgs.push({ at, from: fromA, name: m.envelope?.from?.[0]?.name || '', subject: m.envelope?.subject || '', src: m.source,
                to: (m.envelope?.to || []).map((x: any) => String(x.address || '').toLowerCase()), cc: (m.envelope?.cc || []).map((x: any) => String(x.address || '').toLowerCase()) });
            }
          }
          msgs.sort((a, b) => a.at - b.at);
          for (const mm of msgs) {
            upd.lastSeen = mm.at.toISOString();
            const who = mm.name ? `${mm.name} <${mm.from}>` : mm.from;
            // our own team answered in the thread (e.g. from Gmail): a pending question is answered
            if (OUR.test(mm.from)) { if (upd.askAt) { upd.askAt = null; upd.askDoneAt = mm.at.toISOString(); upd.askDoneBy = who; } continue; }
            // the customer's colleagues tagged in the reply → CC of the next mails (same domain only)
            const known = new Set([...emails(upd.to), ...emails(upd.cc)].map((x) => x.toLowerCase()));
            const doms = new Set([...emails(upd.to), mm.from].map((x) => x.split('@')[1]).filter((d) => d && !FREE.test('@' + d) && !OUR.test('@' + d)));
            const add = [...new Set([mm.from, ...mm.to, ...mm.cc])].filter((x) => x && !known.has(x) && !OUR.test(x) && x !== MAIL_USER.toLowerCase() && doms.has(x.split('@')[1]));
            if (add.length) { upd.cc = [...emails(upd.cc), ...add]; upd.ccAdded = [...(upd.ccAdded || []), ...add.map((x) => ({ x, at: mm.at.toISOString() }))]; }
            let text = '';
            try { const pm: any = await simpleParser(mm.src); text = fresh(pm.text || String(pm.html || '').replace(/<[^>]+>/g, ' ')); } catch (_) { text = ''; }
            const rows = (upd.type === 'inv' || upd.type === 'ack') && !upd.ackAt ? (await threadRows(upd)).filter((e: any) => e.status !== 'Paid') : [];
            const purpose: 'ack' | 'pay' = rows.length && nextKind(upd, rows, TODAY())?.kind === 'ack' ? 'ack' : 'pay';
            const c = await classify(purpose, text || mm.subject, mm.subject, TODAY());
            upd.lastReply = { at: mm.at.toISOString(), from: who, result: c.result, summary: c.summary, payDate: c.payDate, purpose, added: add };
            found++;
            if (c.result === 'question') {
              // a question stops the mails too: they start again only when restarted by hand, not when we reply (Santhosh 14-12-2026)
              upd.askAt = mm.at.toISOString(); upd.askFrom = who; upd.askText = c.summary;
              upd.repliedAt = mm.at.toISOString(); upd.replyFrom = who; upd.replySubject = mm.subject; upd.replyText = c.summary;
              await notifyTeam(`Customer question: ${upd.party}`, `${who} asked: ${c.summary}. Automatic mails are stopped for this thread. Reply to them (Send Payment Mail → open the thread → Reply), then press "Restart automatic mails" if they should go on.`);
            } else if (purpose === 'ack' && c.result === 'done' && !c.paid && !c.payDate) {
              // a plain acknowledgement ("received and accounted"): the acknowledgement follow-ups stop, but the automatic mails go on,
              // so the payment follow-up 7 days before the due date and the overdue reminders still go (Santhosh 16-12-2026)
              upd.ackAt = mm.at.toISOString(); upd.ackFrom = who; upd.ackSubject = mm.subject; upd.ackText = c.summary; upd.askAt = null;
              await notifyTeam(`Invoice acknowledged: ${upd.party}`, `${who}: ${c.summary}. Acknowledgement mails stopped; the payment follow-up (7 days before the due date) and reminders will go automatically.`);
            } else {
              // any other customer reply (paid, payment date, "under process", forwarded, unreadable …): the automatic mails stop
              // until someone checks the reply and restarts them by hand (Santhosh 14-12-2026, KIA: "bill processing under way" got a reminder)
              if (purpose === 'ack' && (c.result === 'done' || c.result === 'pay_date')) { upd.ackAt = mm.at.toISOString(); upd.ackFrom = who; upd.ackSubject = mm.subject; upd.ackText = c.summary; }
              upd.repliedAt = mm.at.toISOString(); upd.replyFrom = who; upd.replySubject = mm.subject; upd.replyText = c.summary; upd.askAt = null;
              if (c.payDate) upd.payDate = c.payDate;
              await notifyTeam(`Customer replied: ${upd.party}`, `${who}: ${c.summary}. Automatic mails are stopped for this thread. Check the reply and press "Restart automatic mails" (Send Payment Mail → open the thread) if they should go on.`);
            }
          }
        }
        await putDoc('mailthread', id, upd);
      }
    } finally { lock.release(); }
  } finally { await cl.logout().catch(() => {}); }
  return found;
}

/* ---------- automatic mails (pg_cron every 5 minutes): one mail a day per open thread ---------- */
/* A thread closed because all its invoices were Paid comes back by itself when one of those invoices is open (not Paid) again –
   (closed by the app as "all invoices paid" – not one closed by hand) e.g. a wrong outstanding Excel marked them Paid and the right file opened them again (SCHWING Stetter, 08-12-2026). It goes on in the
   same Gmail thread with the same reminder count. Archives of the last 30 days; not when an open thread already carries those invoices. */
async function reopenThreads() {
  const { data: ar } = await admin.from('docs').select('id,data').eq('col', 'mailarchive').gte('updated_at', new Date(Date.now() - 30 * 864e5).toISOString());
  if (!ar || !ar.length) return 0;
  const { data: live } = await admin.from('docs').select('id,data').eq('col', 'mailthread');
  const liveIds = new Set((live ?? []).map((r: any) => r.id)), liveInv = new Set((live ?? []).flatMap((r: any) => [...(r.data?.ids || []), ...(r.data?.invs || [])].map(String)));
  const latest = new Map<string, any>();   // newest archive per thread
  for (const r of ar) { const tid = String(r.id).replace(/_\d+$/, ''); const o = latest.get(tid); if (!o || String(r.data?.closedAt || '') > String(o.data?.closedAt || '')) latest.set(tid, r); }
  let n = 0;
  // the thread that mailed last first (when two closed threads carry the same invoices, that one comes back)
  for (const [tid, r] of [...latest].sort((a, b) => String(b[1].data?.lastAt || '').localeCompare(String(a[1].data?.lastAt || '')))) {
    const t = r.data || {}; if (liveIds.has(tid) || t.closedWhy !== 'paid' || [...(t.ids || []), ...(t.invs || [])].some((x: string) => liveInv.has(String(x)))) continue;   // an open thread already carries these invoices
    const ids = (t.ids || []) as string[]; let open = false;
    if (ids.length) { const { data: E } = await admin.from('docs').select('data').eq('col', 'entries').in('id', ids); open = (E ?? []).some((x: any) => x.data && x.data.status !== 'Paid'); }
    else if ((t.invs || []).length) { const { data: E } = await admin.from('docs').select('data').eq('col', 'entries').in('data->>ref', t.invs); open = (E ?? []).some((x: any) => x.data && x.data.status !== 'Paid' && String(x.data.party || '').trim() === String(t.party || '').trim()); }
    if (!open) continue;
    const { closedAt, closedBy, ...rest } = t;
    await putDoc('mailthread', tid, { ...rest, reopenedAt: new Date().toISOString(), reopenedFrom: closedAt || '', lastDay: TODAY() });   // the next automatic mail goes from the next day, not at once
    await admin.from('docs').delete().eq('col', 'mailarchive').eq('id', r.id);
    await admin.from('docs').upsert({ col: 'activity', id: 'a_reo_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6), data: { at: new Date().toISOString(), by: 'auto', byName: 'Automatic mail', action: 'Payment mail thread opened again', detail: `${t.party || ''} · invoice open again · ${(t.invs || []).join(', ')}` } });
    [...(t.ids || []), ...(t.invs || [])].forEach((x: string) => liveInv.add(String(x))); n++;
  }
  return n;
}
async function runCron() {
  try { await reopenThreads(); } catch (e) { console.log('reopen', (e as Error).message); }
  const { data } = await admin.from('docs').select('id,data').eq('col', 'mailthread');
  const ths = (data ?? []).map((r: any) => ({ id: r.id, t: r.data }));
  const A = (await getDoc('meta', 'mailauto')) ?? {}, on = A.on !== false, time = /^\d\d:\d\d$/.test(A.time || '') ? A.time : '10:00';
  const ist = istNow(), today = ist.toISOString().slice(0, 10), mins = ist.getUTCHours() * 60 + ist.getUTCMinutes();
  // no mails to customers on Sundays (IST); Monday's run sends as usual. Reply checks still run.
  const sunday = ist.getUTCDay() === 0;
  const [h, m] = time.split(':').map(Number), sm = h * 60 + m, inWindow = on && !sunday && mins >= sm && mins - sm < 180;
  const nowMs = Date.now();
  const due = inWindow ? ths.filter(({ t }) => !t.repliedAt && !t.askAt && t.lastDay !== today) : [];
  const stale = ths.filter(({ t }) => !t.repliedAt && (!t.lastCheck || nowMs - new Date(t.lastCheck).getTime() > 20 * 60000));
  const toCheck = [...new Map([...due, ...stale].map((x) => [x.id, x])).values()];
  let replied = 0, sent = 0; const errs: string[] = [], skipped: string[] = [];
  const defCc = emails((await getDoc('meta', 'mailcc'))?.cc ?? '');
  try { replied = await checkReplies(toCheck); } catch (e) { errs.push('reply check: ' + (e as Error).message); }
  for (const { id } of due) {
    const t = await getDoc('mailthread', id);
    if (!t || t.repliedAt || t.askAt || t.lastDay === today) continue;
    const c = await getDoc('contacts', pkey(t.party));
    if (c?.autoPaused) { skipped.push(t.party + ' (paused)'); continue; }
    const rows = (await threadRows(t)).filter((e: any) => e.status !== 'Paid').sort((a: any, b: any) => (a.due || '') < (b.due || '') ? -1 : 1);
    if (!rows.length) { await putDoc('mailthread', id, { ...t, lastDay: today, allPaid: true }); continue; }
    const dd = rows.filter((e: any) => e.due).map((e: any) => dn(e.due) - dn(today)), dmin = dd.length ? Math.min(...dd) : null;
    const k = nextKind(t, rows, today);
    if (k.kind === 'fu' && (dmin == null || dmin > 7)) continue;
    // payment follow-ups (7 days before the due date): once every 2 days (Santhosh, 06-12-2026)
    const lastFu = [...(t.log || [])].reverse().find((x: any) => x.kind === 'fu');
    if (k.kind === 'fu' && lastFu && dn(today) - dn(new Date(Date.parse(lastFu.at) + IST).toISOString().slice(0, 10)) < 2) continue;
    // acknowledgement follow-ups: the first one 2 days after the invoice mail (next day when the thread began with an
    // acknowledgement mail), then every day (IST days; the Sunday stop above still applies)
    if (k.kind === 'ack' && dn(today) - dn(new Date(Date.parse(t.lastAt || 0) + IST).toISOString().slice(0, 10)) < ackGap(t)) continue;
    const to = emails(t.to), cc = [...new Map([...emails(t.cc), ...defCc].map((x) => [x.toLowerCase(), x])).values()];
    if (!to.length) { skipped.push(t.party + ' (no mail ID)'); continue; }
    try {
      const amt = rows.reduce((a: number, e: any) => a + (e.amount || 0), 0);
      await sendInThread({ t, id, party: t.party, to, cc, html: mailBody(t.party, await poRows(rows, (t.parties || []).length > 0), k.kind, k.remN, today), n: t.count ?? 0, kind: k.kind, inv: rows.map((e: any) => e.ref), ids: rows.map((e: any) => e.id), amount: amt, by: 'auto', byName: 'Automatic', auto: true });
      await admin.from('docs').upsert({ col: 'activity', id: 'a_auto_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6), data: { at: new Date().toISOString(), by: 'auto', byName: 'Automatic mail', action: 'Payment mail', detail: `${t.party}${t.contactName && t.contactName !== 'Main contact' ? ' (' + t.contactName + ')' : ''} · ${k.kind === 'rem' ? 'Reminder ' + k.remN : k.kind === 'ack' ? 'Invoice acknowledgement ' + ackLabel(k.remN) : 'Follow-up (due in ' + dmin + ' days)'} (automatic) · ${rows.length} invoice(s) ₹${Math.trunc(amt).toLocaleString('en-IN')}` } });
      sent++;
    } catch (e) { errs.push(t.party + ': ' + (e as Error).message); await putDoc('mailthread', id, { ...t, lastDay: today, autoErr: (e as Error).message }); }
  }
  return { on, time, sunday, checked: toCheck.length, replied, sent, skipped, errs };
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
    const me = await getDoc('users', user.id);
    const role = me?.active === false ? null : me?.role;
    if (role !== 'Admin' && !(role === 'Sub Admin' && me?.canAlert === true)) return json({ error: 'Only the Admin and Sub Admins with alert access can send payment mails' }, 403);
    const body = await req.json();

    if (body.action === 'status') return json({ ready: !!MAIL_PASS, from: MAIL_USER, accounts: !!ACC_PASS, accountsFrom: ACC_USER });

    if (body.action === 'check') {
      const { data } = await admin.from('docs').select('id,data').eq('col', 'mailthread');
      const list = (data ?? []).map((r: any) => ({ id: r.id, t: r.data })).filter((x: any) => !body.threadId || x.id === body.threadId);
      return json({ ok: true, replied: await checkReplies(list) });
    }

    const party = String(body.party ?? '').trim();
    if (!party) return json({ error: 'Customer is required' }, 400);
    const threadId = body.threadId ? String(body.threadId) : '';
    let t: any = null;
    if (threadId) { t = await getDoc('mailthread', threadId); if (!t) return json({ error: 'This mail thread was closed. Refresh the page.' }, 409); }

    if (body.action === 'reset') {
      if (t) {
        await putDoc('mailarchive', threadId + '_' + Date.now(), { ...t, closedAt: new Date().toISOString(), closedBy: user.id, closedWhy: body.why === 'paid' ? 'paid' : 'manual' });
        await admin.from('docs').delete().eq('col', 'mailthread').eq('id', threadId);
      }
      return json({ ok: true });
    }

    // Admin / Sub Admin answers the customer's question from the app, in the same Gmail thread; the automatic mails start again
    if (body.action === 'answer') {
      if (!t) return json({ error: 'Thread not found' }, 404);
      const SA = body.from === 'accounts' || body.from === 'finance' ? SND[body.from] : sndOf(t);
      if (!SA.pass) return json({ error: 'Mail is not set up for ' + SA.user }, 400);
      const txt = String(body.text ?? '').trim(); if (!txt) return json({ error: 'Write the reply first' }, 400);
      if (Number(body.n ?? -1) !== Number(t.count || 0)) return json({ error: 'This mail thread changed (someone else just sent a mail). Refresh and try again.' }, 409);
      const html = txt.split(/\n{2,}/).map((x) => `<p style="margin:0 0 12px">${esc(x).replace(/\n/g, '<br>')}</p>`).join('') + `<p style="margin:0">Best Regards,<br>Accounts Department<br>Expert Corporate Solutions</p>`;
      const files = (Array.isArray(body.files) ? body.files : []).filter((f: any) => f && f.filename && f.content).slice(0, 5).map((f: any) => ({ filename: String(f.filename).slice(0, 150), content: String(f.content), contentType: f.contentType ? String(f.contentType) : undefined }));
      const nt = await sendInThread({ t, id: threadId, party: t.party, to: emails(t.to), cc: emails(t.cc), html, n: t.count || 0, inv: [], ids: [], amount: 0, by: user.id, byName: me?.name ?? '', kind: 'answer', files, as: SA.key });
      // restart: the reply also restarts the automatic mails (Santhosh 16-12-2026); the next one goes from tomorrow (lastDay = today)
      const rs = body.restart === true ? { repliedAt: null, replyFrom: null, replySubject: null, lastSeen: new Date().toISOString(), replyIgnoredAt: new Date().toISOString(), autoErr: null } : {};
      await putDoc('mailthread', threadId, { ...nt, askAt: null, askDoneAt: new Date().toISOString(), askDoneBy: me?.name ?? '', lastDay: TODAY(), ...rs });
      return json({ ok: true, count: nt.count });
    }
    if (body.action === 'askSkip') {
      if (!t) return json({ error: 'Thread not found' }, 404);
      // "continue without replying" is a restart by hand (Santhosh 14-12-2026)
      await putDoc('mailthread', threadId, { ...t, askAt: null, askDoneAt: new Date().toISOString(), askDoneBy: (me?.name ?? '') + ' (no reply needed)', repliedAt: null, replyFrom: null, replySubject: null, lastSeen: new Date().toISOString(), replyIgnoredAt: new Date().toISOString(), startedAt: new Date().toISOString(), autoErr: null });
      return json({ ok: true });
    }
    if (body.action === 'resume') {
      if (!t) return json({ error: 'Thread not found' }, 404);
      await putDoc('mailthread', threadId, { ...t, repliedAt: null, replyFrom: null, replySubject: null, askAt: null, lastSeen: new Date().toISOString(), replyIgnoredAt: new Date().toISOString(), startedAt: new Date().toISOString(), autoErr: null });
      return json({ ok: true });
    }

    const S0 = sndOf(t, body.from);
    if (!S0.pass) return json({ error: 'Mail is not set up yet for ' + S0.user + '. Add its Gmail app password in Supabase (secret ' + (S0.key === 'accounts' ? 'ACCOUNTS_APP_PASSWORD' : 'GMAIL_APP_PASSWORD') + ').' }, 400);
    const to = emails(body.to), cc = emails(body.cc);
    if (!to.length) return json({ error: 'Add at least one valid To email ID' }, 400);
    const n = Number(body.n ?? 0), expected = t ? Number(t.count || 0) : 0;
    if (n !== expected) return json({ error: 'This mail thread changed (someone else just sent a mail). Refresh and try again.' }, 409);
    const html = String(body.html ?? '');
    if (!html) return json({ error: 'Mail body is empty' }, 400);
    const files = t ? [] : (Array.isArray(body.files) ? body.files : []).filter((f: any) => f && f.filename && f.content).map((f: any) => ({ filename: String(f.filename).slice(0, 150), content: String(f.content), contentType: f.contentType ? String(f.contentType) : undefined }));
    if (files.reduce((a: number, f: any) => a + f.content.length * 0.75, 0) > 15 * 1024 * 1024) return json({ error: 'Attachments are too big. Keep them under 15 MB in total.' }, 400);
    const id = threadId || pkey(party) + '_' + Date.now().toString(36);
    const kind = ['inv', 'out', 'fu', 'rem', 'ack'].includes(body.kind) ? body.kind : 'out';
    // a new thread from accounts@: only this first mail goes from accounts@ (finance@ in CC); the thread stays on finance@,
    // so the automatic reminders go from finance@ (Santhosh 16-12-2026)
    const parties = !t && Array.isArray(body.parties) ? body.parties.map((x: any) => String(x).trim()).filter(Boolean).slice(0, 30) : undefined;
    const nt = await sendInThread({ parties, snd: t ? S0.key : 'finance', as: S0.key, files, kind, type: t ? undefined : (body.type === 'inv' ? 'inv' : body.type === 'ack' ? 'ack' : 'out'), t, id, party, to, cc, html, n, inv: (body.inv ?? []).map(String), ids: (body.ids ?? []).map(String), amount: Number(body.amount ?? 0), by: user.id, byName: me?.name ?? '', contactId: String(body.contactId || ''), contactName: String(body.contactName || '') });
    const key = pkey(party), c = await getDoc('contacts', key);
    const pid = nt.contactId, ppl: any[] = c?.people ?? [];
    if (pid && ppl.some((x: any) => x.id === pid)) await putDoc('contacts', key, { ...(c ?? {}), party, people: ppl.map((x: any) => x.id === pid ? { ...x, to: to.join(', '), cc: cc.join(', ') } : x) });
    else await putDoc('contacts', key, { ...(c ?? {}), party, to: to.join(', '), cc: cc.join(', ') });
    return json({ ok: true, count: nt.count, threadId: id });
  } catch (e) {
    return json({ error: String((e as Error).message ?? e) }, 500);
  }
});
