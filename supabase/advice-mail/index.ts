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
// purchase team heads in CC on customer receipt mails: Vignesh, Karthik, Sundar (Santhosh, 05-12-2026)
// receipt mails CC (Santhosh 15-12-2026: karthik@expert… → Karthik's karthikm@branditude.in, Prabu added)
const RCPT_PUR_CC = ['vr@expertcorporatesolutions.com', 'karthikm@branditude.in', 'sundar@branditude.in', 'prabu@expertcorporatesolutions.com'];
// Hariharan (accounts3@) gets every advice; management (Bala, Sam, Shanmugam) only the supplier ones, not expenses
const SUP_CC = ['accounts3@expertcorporatesolutions.com'];
// purchase mails (purchase orders, purchase invoices) go from Hariharan's ID accounts3@; where accounts3@ would be in CC, accounts@ goes instead
const PO_FROM = 'accounts3@expertcorporatesolutions.com';
const PO_PASS = (Deno.env.get('ACCOUNTS3_APP_PASSWORD') || '').replace(/\s+/g, '');
// internal mails: accounts@, bala@ and sam@ are always in CC (left out only when they are the sender or already in To);
// shanmugam@ comes only with supplier payment advices and receipt mails (FIXED_CC) – not with expense advices or PO mails (Santhosh, 03-12-2026)
const MGMT_NO_SH = FIXED_CC.filter((x) => !/^shanmugam@/i.test(x));
const MUST_CC = ['accounts@expertcorporatesolutions.com', 'bala@expertcorporatesolutions.com', 'sam@expertcorporatesolutions.com'];
const withMust = (to: string[], cc: string[], from: string) => { const skip = new Set([...to, from].map((x) => x.toLowerCase())); return [...new Map([...cc, ...MUST_CC].filter((x) => !skip.has(x.toLowerCase())).map((x) => [x.toLowerCase(), x])).values()]; };
// ENQ numbers for internal mails (subject + body), so every mail of one enquiry can be found by searching its number:
// from the enq fields (e.g. "8617-A, 8380-A", "ENQ-8478") and from the number at the end of each product name (e.g. "Welspun Towel -8617-A")
const enqTok = (v: unknown) => String(v ?? '').toUpperCase().match(/\b\d{4,6}(?:-[A-Z])?\b/g) || [];
const enqTail = (nm: unknown) => { const m = /(?:-|ENQ[\s\-#:]*)\s*(\d{4,6}(?:-[A-Z])?)\s*$/i.exec(String(nm ?? '').trim()); return m ? [m[1].toUpperCase()] : []; };
const enqOf = (fields: unknown[], names: unknown[]) => [...new Set([...fields.flatMap(enqTok), ...names.flatMap(enqTail)])];
const enqTxt = (L: string[]) => L.length ? 'ENQ ' + L.join(', ') : 'ENQ not given';
const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const fdate = (d: string) => { const m = /(\d\d)\/(\d\d)\/(\d{4})/.exec(d || ''); return m ? m[1] + '-' + MON[+m[2] - 1] + '-' + m[3] : (d || ''); };
const n2 = (n: number) => (+n || 0).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

const url = Deno.env.get('SUPABASE_URL')!;
const admin = createClient(url, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!);
const getDoc = async (col: string, id: string) => (await admin.from('docs').select('data').eq('col', col).eq('id', id).maybeSingle()).data?.data ?? null;

// x-internal: the 7 pm job (function adv-eod) sends one request's advice mail as the payment admin (Santhosh 11-12-2026)
Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors });
  try {
    // self-test (server key only): Gmail login check + a test mail to accounts@ itself
    const ck = req.headers.get('x-cron-key');
    // the 7 pm job calling itself for one request: acts as the payment admin
    const ik = req.headers.get('x-internal'); let internal = false;
    if (ik) { const { data: s0 } = await admin.from('app_secrets').select('v').eq('k', 'mail_cron').maybeSingle(); if (!s0 || s0.v !== ik) return json({ error: 'Bad key' }, 401); internal = true; }
    if (ck) {
      const { data: s } = await admin.from('app_secrets').select('v').eq('k', 'mail_cron').maybeSingle();
      if (!s || s.v !== ck) return json({ error: 'Bad key' }, 401);
      if (new URL(req.url).searchParams.get('po') === '1') { if (!PO_PASS) return json({ ready: false, error: 'ACCOUNTS3_APP_PASSWORD not found' }); const t3 = nodemailer.createTransport({ host: 'smtp.gmail.com', port: 465, secure: true, auth: { user: PO_FROM, pass: PO_PASS } }); await t3.verify(); return json({ ready: true, from: PO_FROM }); }
      if (!PASS) return json({ ready: false, error: 'ACCOUNTS_APP_PASSWORD not found' });
      const tr = nodemailer.createTransport({ host: 'smtp.gmail.com', port: 465, secure: true, auth: { user: FROM, pass: PASS } });
      await tr.verify();
      await tr.sendMail({ from: { name: 'Accounts Department - Expert Corporate Solutions', address: FROM }, to: [FROM], subject: 'ExpertOne – payment advice mail test', html: '<p>This is a test from ExpertOne. Payment advice mails are set up and will go from this ID.</p>' });
      return json({ ready: true, from: FROM, test: 'sent to ' + FROM });
    }
    const caller = createClient(url, Deno.env.get('SUPABASE_ANON_KEY')!, { global: { headers: { Authorization: req.headers.get('Authorization') ?? '' } } });
    const { data: { user } } = internal ? { data: { user: { id: 'auto' } as any } } : await caller.auth.getUser();
    if (!user) return json({ error: 'Not signed in' }, 401);
    const me = internal ? { prRole: 'admin', active: true, name: 'Automatic' } : await getDoc('users', user.id);
    // Purchase Order mails (kind 'por' = PO request raised in Tally, kind 'po' = a PO from the Purchase Order List): sent from
    // accounts3@ by the PO desk (Hariharan) or an Admin. To = the executive, CC = their manager + management. The Tally PO is attached when there is one.
    const pb = req.method === 'POST' ? await req.clone().json().catch(() => ({})) : {};
    // PO request mail (kind 'porreq', Santhosh 19-12-2026): when an executive sends a PO request, a mail goes from accounts@ in their name
    // To = accounts2@ + accounts3@ (PO desk), CC = the requester, their manager, Bala, Sam. The internal-app PO is attached.
    // The message id is kept (advmail porreq_<id>) so the "PO Raised" mail goes back as a reply-all on this same mail.
    if (pb.kind === 'porreq') {
      const por = await getDoc('por', String(pb.id || '')); if (!por) return json({ error: 'PO request not found' }, 404);
      if (!internal && (!me || me.active === false || !(por.by === user.id || me.role === 'Admin'))) return json({ error: 'Only the person who made the request can send its mail' }, 403);
      if (!PASS) return json({ error: 'Mail not set up: ACCOUNTS_APP_PASSWORD missing' }, 400);
      const u = await getDoc('users', por.by), ue = u && ok(u.email) ? String(u.email).trim() : '';
      const mid = por.mgr || u?.managerId || u?.prManagerId, m = mid ? await getDoc('users', mid) : null;
      const to = ['accounts2@expertcorporatesolutions.com', 'accounts3@expertcorporatesolutions.com'];
      const cc = withMust(to, [...(ue ? [ue] : []), ...(m && ok(m.email) ? [String(m.email).trim()] : []), ...MGMT_NO_SH], FROM);
      const files: any[] = [], dir = 'por/' + por.id, { data: FL } = await admin.storage.from('pr-files').list(dir, { limit: 100 });
      for (const f of (FL || []).filter((x: any) => /^int_/.test(x.name)).slice(0, 5)) {
        const { data: blob } = await admin.storage.from('pr-files').download(dir + '/' + f.name);
        if (blob) { const u8 = new Uint8Array(await blob.arrayBuffer()); let bin = ''; for (let i = 0; i < u8.length; i += 32768) bin += String.fromCharCode(...u8.subarray(i, i + 32768));
          files.push({ filename: String(f.name).replace(/^int_[a-z0-9]+_/, ''), content: btoa(bin), encoding: 'base64', contentType: blob.type || 'application/pdf' }); }
      }
      const p = (t: string) => `<p style="margin:0 0 12px">${t}</p>`, cr = por.crm, nm = (u && u.name) || (cr && cr.raised_by) || 'Executive';
      // a PO request made from a CRM PO (function crm-po, 30-12-2026): no PDF – the CRM PO is written in the mail
      const td = 'border:1px solid #999;padding:4px 6px', crmHtml = cr ? p(`PO from the CRM: <b>${E(cr.po_number)}</b>${cr.po_date ? ' dated ' + E(String(cr.po_date).split('-').reverse().join('-')) : ''}`) +
        p([['Supplier', cr.vendor?.name], ['GSTIN', cr.vendor?.gstin], ['Contact', [cr.vendor?.contact, cr.vendor?.phone].filter(Boolean).join(', ')], ['Customer', cr.customer], ['SO No', cr.so], ['ENQ No', cr.enq], ['Expected delivery', cr.expected_delivery ? String(cr.expected_delivery).split('-').reverse().join('-') : ''], ['Payment terms', cr.payment_terms], ['Approved in CRM by', cr.approved_by]].filter(([, v]) => v).map(([k, v]) => `${E(k)}: ${E(v)}`).join('<br>')) +
        `<table style="border-collapse:collapse;font-family:Verdana,Arial,sans-serif;font-size:12px;margin:0 0 12px"><tr>${['Product', 'Qty', 'Rate', 'GST %', 'Amount', 'Total'].map((h) => `<th style="${td};background:#eee">${h}</th>`).join('')}</tr>` +
        (cr.items || []).map((l: any) => `<tr><td style="${td}">${E(l.product)}</td><td style="${td};text-align:right">${E(l.quantity)}</td><td style="${td};text-align:right">${n2(l.rate)}</td><td style="${td};text-align:right">${E(l.gst_percent)}</td><td style="${td};text-align:right">${n2(l.amount)}</td><td style="${td};text-align:right">${n2(l.total)}</td></tr>`).join('') +
        `<tr><td style="${td}" colspan="5"><b>Grand total</b></td><td style="${td};text-align:right"><b>${n2(cr.grand_total)}</b></td></tr></table>` : '';
      const subject = `PO Request – ${por.no} – ${nm}${cr ? " – CRM PO " + cr.po_number : ""}`;
      const html = `<div style="font-family:Verdana,Arial,sans-serif;font-size:13px;color:#000">` + p('Dear Accounts Team,') +
        p(cr ? 'Please raise the Purchase Order in Tally for the CRM PO below and send it back on this mail.' : 'Please raise the Purchase Order in Tally for the attached PO and send it back on this mail.') + crmHtml +
        p([['Request No', por.no], ['Date', String(por.date || '').split('-').reverse().join('-')], ['Requested by', nm], ['Manager', m?.name], ['Remarks', por.remarks]].filter(([, v]) => v).map(([k, v]) => `${E(k)}: ${E(v)}`).join('<br>')) +
        `<p style="margin:0">Regards,<br>${E(nm)}<br>Expert Corporate Solutions</p></div>`;
      const msgId = `<por-req-${String(por.id).replace(/[^A-Za-z0-9_-]/g, '')}-${Date.now().toString(36)}@expertcorporatesolutions.com>`;
      const tr = nodemailer.createTransport({ host: 'smtp.gmail.com', port: 465, secure: true, auth: { user: FROM, pass: PASS } });
      await tr.sendMail({ from: { name: `${nm} via ExpertOne`, address: FROM }, ...(ue ? { replyTo: ue } : {}), to, cc, subject, html, attachments: files, messageId: msgId });
      await admin.from('docs').upsert({ col: 'advmail', id: 'porreq_' + por.id, data: { id: por.id, at: new Date().toISOString(), by: internal ? (por.by || 'crm') : user.id, to, cc, subject, msgId, files: files.length } });
      return json({ ok: true, to: to.join(', '), cc });
    }
    if (pb.kind === 'por' || pb.kind === 'po') {
      if (!me || me.active === false || !(me.role === 'Admin' || user.id === '964ec079-0dc3-4bb5-b24b-2988749362e0')) return json({ error: 'Only Hariharan or an Admin can send PO mails' }, 403);
      if (!PO_PASS) return json({ error: 'PO mail not set up: add ACCOUNTS3_APP_PASSWORD (Gmail app password of accounts3@) in Supabase' }, 400);
      let por: any = null, po: any = null;
      if (pb.kind === 'por') { por = await getDoc('por', String(pb.id || '')); if (!por) return json({ error: 'PO request not found' }, 404); if (por.status !== 'PO Raised') return json({ error: 'PO request is not raised yet' }, 400); if (por.poId) po = await getDoc('mat_po', por.poId); }
      else { po = await getDoc('mat_po', String(pb.id || '')); if (!po) return json({ error: 'Purchase order not found' }, 404); if (po.porId) por = await getDoc('por', po.porId); }
      const uid = (por && por.by) || (po && po.exec) || '';
      const u = uid ? await getDoc('users', uid) : null, to = u && ok(u.email) ? String(u.email).trim() : '';
      if (!to) return json({ error: (u ? u.name + ' has no mail ID' : 'no executive on this PO') }, 400);
      const mid = (por && por.mgr) || u?.managerId || u?.prManagerId, m = mid ? await getDoc('users', mid) : null;
      // accounts3@ is the sender, so accounts@ takes its place in CC
      const cc = [...new Map([...(m && ok(m.email) ? [String(m.email).trim()] : []), ...MGMT_NO_SH, FROM]
        .filter((x) => x.toLowerCase() !== to.toLowerCase() && x.toLowerCase() !== PO_FROM.toLowerCase()).map((x) => [x.toLowerCase(), x])).values()];
      // a request raised as several Tally POs (por.poIds, Santhosh 30-12-2026): every PO in one mail
      const POS: any[] = por && Array.isArray(por.poIds) && por.poIds.length > 1 ? (await Promise.all(por.poIds.map((i: string) => getDoc('mat_po', i)))).filter(Boolean) : (po ? [po] : []);
      const poNo = POS.length > 1 ? POS.map((x: any) => x.no).join(', ') : ((po && po.no) || (por && por.poNo) || ''), sup = POS.length > 1 ? [...new Set(POS.map((x: any) => x.supName).filter(Boolean))].join(', ') : ((po && po.supName) || (por && por.supName) || '');
      const L = (POS.length > 1 ? POS.flatMap((x: any) => (x.lines || []).map((l: any) => ({ ...l, _po: x.no }))) : ((po && po.lines) || [])) as any[];
      const gross = POS.length ? Math.round((L.reduce((a, l) => a + (+l.value || 0) * (1 + (+l.gst || 0) / 100), 0) + POS.reduce((a: number, x: any) => a + (+x.other || 0), 0)) * 100) / 100 : (+(por && por.value) || 0);
      const val = (por && +por.value) || gross;
      const files: any[] = [];
      if (por) {
        const dir = 'por/' + (po?.porId || pb.id), { data: FL } = await admin.storage.from('pr-files').list(dir, { limit: 100 });
        // every Tally PO attached to the request (the newest copy of each file name), not only the first one (Santhosh 30-12-2026)
        const TF = [...new Map((FL || []).filter((x: any) => /^tally_/.test(x.name)).sort((a: any, b: any) => String(b.name).localeCompare(String(a.name))).map((x: any) => [String(x.name).replace(/^tally_[0-9a-z]+_/, '').toLowerCase(), x])).values()] as any[];
        for (const f of TF) {
          const { data: blob } = await admin.storage.from('pr-files').download(dir + '/' + f.name);
          if (blob) { const pdfx = /\.pdf$/i.test(f.name); const u8 = new Uint8Array(await blob.arrayBuffer()); let bin = ''; for (let i = 0; i < u8.length; i += 32768) bin += String.fromCharCode(...u8.subarray(i, i + 32768));
            files.push({ filename: TF.length > 1 ? String(f.name).replace(/^tally_[0-9a-z]+_/, '') : `Purchase Order ${String(poNo || por.no).replace(/[\\/:*?"<>|]+/g, '-')}${pdfx ? '.pdf' : (f.name.match(/\.[a-z0-9]+$/i)?.[0] || '')}`, content: btoa(bin), encoding: 'base64', contentType: blob.type || (pdfx ? 'application/pdf' : 'image/jpeg') }); }
        }
      }
      const p = (t: string) => `<p style="margin:0 0 12px">${t}</p>`, td = 'style="border:1px solid #ccc;padding:4px 6px"';
      const tbl = L.length ? `<table style="border-collapse:collapse;font-size:12px;margin:0 0 12px"><tr><th ${td}>Sl</th>${POS.length > 1 ? `<th ${td}>PO</th>` : ''}<th ${td}>Product</th><th ${td}>Qty</th><th ${td}>Rate</th><th ${td}>Amount</th><th ${td}>GST %</th></tr>` +
        L.map((l, i) => `<tr><td ${td}>${i + 1}</td>${POS.length > 1 ? `<td ${td}>${E(l._po)}</td>` : ''}<td ${td}>${E(l.name)}</td><td ${td} align="right">${E(l.qty)} ${E(l.unit || '')}</td><td ${td} align="right">${n2(l.rate)}</td><td ${td} align="right">${n2(l.value)}</td><td ${td} align="right">${E(l.gst || 0)}</td></tr>`).join('') + '</table>' : '';
      const pm = poNo ? (await admin.from('pr_po').select('enq').ilike('po_num', poNo).limit(1).maybeSingle()).data : null;
      const EQ = enqOf([po?.enq, ...L.map((l) => l.enq), pm?.enq], L.map((l) => l.name));
      // a PO request that was mailed (porreq): the PO goes back as a reply-all on that request mail (Santhosh 19-12-2026)
      const rq = por ? await getDoc('advmail', 'porreq_' + por.id) : null;
      const subject = rq && rq.subject ? 'Re: ' + rq.subject : `Purchase Order – ${poNo} – ${sup}${val ? ' – ₹' + n2(val) : ''}${por ? ' (' + por.no + ')' : ''} – ${enqTxt(EQ)}`;
      const html = `<div style="font-family:Verdana,Arial,sans-serif;font-size:13px;color:#000">` + p(`Dear ${E(u.name || 'Sir/Madam')},`) +
        p(por ? `Your PO request <b>${E(por.no)}</b> has been raised.` : `Please find the purchase order <b>${E(poNo)}</b> below.`) +
        p([['ENQ', EQ.join(', ') || 'not given'], [POS.length > 1 ? 'PO Numbers' : 'PO Number', poNo], ['PO Date', POS.length > 1 ? '' : po?.date ? po.date.split('-').reverse().join('-') : ''], ['Supplier', sup], ['PO Value (with GST)', val ? '₹' + n2(val) : ''], ['Your remarks', por?.remarks]].filter(([, v]) => v).map(([k, v]) => `${E(k)}: ${E(v)}`).join('<br>')) +
        tbl + (files.length ? p(files.length > 1 ? `The ${files.length} POs are attached for your reference.` : 'The PO is attached for your reference.') : '') + `<p style="margin:0">Regards,<br>Hariharan<br>Accounts Department<br>Expert Corporate Solutions</p></div>`;
      const tr = nodemailer.createTransport({ host: 'smtp.gmail.com', port: 465, secure: true, auth: { user: PO_FROM, pass: PO_PASS } });
      const cc2 = withMust([to], rq ? [...cc, ...(rq.to || []), ...(rq.cc || [])] : cc, PO_FROM);
      await tr.sendMail({ from: { name: 'Accounts - Expert Corporate Solutions', address: PO_FROM }, to: [to], cc: cc2, subject, html, attachments: files, ...(rq && rq.msgId ? { inReplyTo: rq.msgId, references: [rq.msgId] } : {}) });
      const key = 'po_' + ((po && po.id) || pb.id), prev = await getDoc('advmail', key);
      await admin.from('docs').upsert({ col: 'advmail', id: key, data: { id: (po && po.id) || pb.id, at: new Date().toISOString(), by: user.id, to, cc: cc2, subject, pdf: !!files.length, sends: ((prev && prev.sends) || 0) + 1, firstAt: (prev && prev.firstAt) || new Date().toISOString() } });
      return json({ ok: true, to, cc: cc2, pdf: files.length > 0 });
    }
    // Pending Supplier Bills (kind 'pdb', Santhosh 09-12-2026): the Admin side ticks rows; the app sends one call per purchase executive.
    // From accounts3@. To = the executive, CC = their manager + accounts@, bala@, sam@. The rows (worked out in the app from the Tally ledgers) are listed in a table.
    if (pb.kind === 'pdb') {
      const top = me && me.active !== false && (me.role === 'Admin' || me.role === 'Sub Admin' || user.id === '964ec079-0dc3-4bb5-b24b-2988749362e0');
      if (!top) return json({ error: 'Only the Admin, Sub Admins or Hariharan can mail pending supplier bills' }, 403);
      if (!PO_PASS) return json({ error: 'mail not set up: add ACCOUNTS3_APP_PASSWORD (Gmail app password of accounts3@) in Supabase' }, 400);
      const u = await getDoc('users', String(pb.exec || '')), to = u && ok(u.email) ? String(u.email).trim() : '';
      if (!u) return json({ error: 'executive not found' }, 404);
      if (!to) return json({ error: u.name + ' has no mail ID (Admin → Users)' }, 400);
      const R = (Array.isArray(pb.rows) ? pb.rows : []).slice(0, 300).map((r: any) => ({ key: String(r.key || '').slice(0, 300), sup: String(r.sup || ''), gst: String(r.gst || ''), co: String(r.co || ''), date: String(r.date || ''), no: String(r.no || ''), ref: String(r.ref || ''), amt: +r.amt || 0, days: +r.days || 0, full: !!r.full }));
      if (!R.length) return json({ error: 'no rows' }, 400);
      const mid = u.managerId || u.prManagerId, m = mid ? await getDoc('users', mid) : null;
      const cc = withMust([to], [...(m && ok(m.email) ? [String(m.email).trim()] : []), FROM], PO_FROM);
      const total = Math.round(R.reduce((a: number, r: any) => a + r.amt, 0) * 100) / 100;
      const dd = (d: string) => d ? d.split('-').reverse().map((v, i) => i === 1 ? MON[+v - 1] : v).join('-') : '';
      const td = 'style="border:1px solid #999;padding:5px 7px;vertical-align:top"', p = (t: string) => `<p style="margin:0 0 12px">${t}</p>`;
      const CO: Record<string, string> = { B: 'Branditude', E: 'Expert' };
      const rows = R.map((r: any, i: number) => `<tr><td ${td}>${i + 1}</td><td ${td}>${E(r.sup)}${r.gst ? '<br><span style="font-size:11px;color:#555">' + E(r.gst) + '</span>' : ''}</td><td ${td}>${E(CO[r.co] || r.co)}</td><td ${td}>${E(dd(r.date))}</td><td ${td}>${E([r.no, r.ref].filter(Boolean).join(' · '))}${r.full ? ' (PO fully paid)' : ''}</td><td ${td} align="right">₹${n2(r.amt)}</td><td ${td} align="right">${r.days}</td></tr>`).join('');
      const tbl = `<table style="border-collapse:collapse;font-size:12px;margin:0 0 12px"><tr><th ${td}>Sl</th><th ${td}>Supplier</th><th ${td}>Company</th><th ${td}>Paid on</th><th ${td}>Payment no / ref</th><th ${td}>Amount paid, bill pending</th><th ${td}>Days</th></tr>${rows}<tr><td ${td} colspan="5" align="right"><b>Total</b></td><td ${td} align="right"><b>₹${n2(total)}</b></td><td ${td}></td></tr></table>`;
      const subject = `Pending Supplier Bills – ${u.name} – ${R.length} payment${R.length === 1 ? '' : 's'} – ₹${n2(total)}`;
      const html = `<div style="font-family:Verdana,Arial,sans-serif;font-size:13px;color:#000">` + p(`Dear ${E(u.name)},`) +
        p(`We have made the following payment${R.length === 1 ? '' : 's'} to your supplier${R.length === 1 ? '' : 's'}, but the supplier's bill is not received yet.`) + tbl +
        p(`Kindly collect the bill${R.length === 1 ? '' : 's'} from the supplier${R.length === 1 ? '' : 's'} and upload ${R.length === 1 ? 'it' : 'them'} in ExpertOne (Pending Supplier Bills → Upload bill) at the earliest.`) +
        `<p style="margin:0">Regards,<br>Hariharan<br>Accounts Department<br>Expert Corporate Solutions</p></div>`;
      const tr = nodemailer.createTransport({ host: 'smtp.gmail.com', port: 465, secure: true, auth: { user: PO_FROM, pass: PO_PASS } });
      await tr.sendMail({ from: { name: 'Accounts - Expert Corporate Solutions', address: PO_FROM }, to: [to], cc, subject, html });
      // remember which rows were mailed (shown as "Mailed" in the list)
      const now = new Date().toISOString(), cur = (await getDoc('meta', 'pdmail')) || {};
      for (const r of R) if (r.key) { const o = cur[r.key] || {}; cur[r.key] = { at: now, by: user.id, to, sends: (o.sends || 0) + 1 }; }
      await admin.from('docs').upsert({ col: 'meta', id: 'pdmail', data: cur });
      return json({ ok: true, to, cc, n: R.length });
    }
    // Customer receipt mails (kind 'rcpt'): the accounts team ticks receipts in the Receipt List; the app groups them by area and
    // sends one mail per area from accounts@. To = the executives who handle that area, CC = their managers + management
    // (Bala, Sam, Shanmugam) + accounts@ rules. A mail carries only that area's receipts.
    if (pb.kind === 'rcpt') {
      if (!me || me.active === false || me.role !== 'Admin') return json({ error: 'Only the Admin can mail receipts' }, 403);   // Admin only (Santhosh, 02-12-2026)
      if (!PASS) return json({ error: 'mail not set up (add ACCOUNTS_APP_PASSWORD in Supabase)' }, 400);
      const area = String(pb.area || '').trim(), ids = (Array.isArray(pb.ids) ? pb.ids : []).map(String).slice(0, 200);
      if (!area || !ids.length) return json({ error: 'area and receipts are needed' }, 400);
      const { data: RD } = await admin.from('docs').select('id, data').eq('col', 'mat_rcpt').in('id', ids);
      const R = (RD || []).map((x: any) => x.data).filter(Boolean).sort((a: any, b: any) => String(a.date).localeCompare(String(b.date)) || String(a.no).localeCompare(String(b.no), undefined, { numeric: true }));
      if (!R.length) return json({ error: 'receipts not found' }, 404);
      // Branditude receipts / invoices are never mailed to anyone (Santhosh 10-12-2026)
      if (R.some((x: any) => x.co === 'B')) return json({ error: 'Branditude receipts are not mailed. Untick them and send only Expert receipts.' }, 400);
      const { data: UD } = await admin.from('docs').select('data').eq('col', 'users');
      const U = (UD || []).map((x: any) => x.data).filter((u: any) => u && u.active !== false);
      const exAll = U.filter((u: any) => (u.subs || []).includes(area) && u.role !== 'Admin' && u.role !== 'Sub Admin'), ex = exAll.filter((u: any) => ok(u.email));
      // managers of everyone who handles the area (even when that executive has no mail ID yet)
      const mgrs = [...new Set(exAll.map((u: any) => u.managerId).filter(Boolean))].map((id) => U.find((u: any) => u.id === id)).filter((m: any) => m && ok(m.email));
      const toL = ex.length ? ex : mgrs;
      // app chat goes to everyone handling the area and their managers, with or without a mail ID
      // Anbu (finance@) also gets the app chat of every receipt mail (Santhosh, 02-12-2026)
      const finU = U.filter((u: any) => String(u.email || '').trim().toLowerCase() === 'finance@expertcorporatesolutions.com').map((u: any) => u.id);
      const chatTo = [...new Set([...exAll.map((u: any) => u.id), ...exAll.map((u: any) => u.managerId), ...finU].filter((id) => id && id !== user.id && U.some((u: any) => u.id === id)))];
      if (!toL.length && !chatTo.length) return json({ error: `nobody handles ${area} – set the area in Admin → Users` }, 400);
      const to = [...new Set(toL.map((u: any) => String(u.email).trim()))];
      // finance@ also in CC on receipt mails (Santhosh, 02-12-2026)
      const cc = withMust(to, [...(ex.length ? mgrs.map((m: any) => String(m.email).trim()) : []), ...FIXED_CC, 'finance@expertcorporatesolutions.com', ...RCPT_PUR_CC], FROM);
      const party = (x: any) => ((x.lines || []).find((l: any) => !l.bank && l.side === 'cr') || {}).ledger || '';
      const bank = (x: any) => ((x.lines || []).find((l: any) => l.bank) || {}).ledger || '';
      const bills = (x: any) => (x.lines || []).filter((l: any) => !l.bank && l.side === 'cr').flatMap((l: any) => l.bills || []);
      const refs = [...new Set(R.flatMap((x: any) => bills(x).filter((b: any) => b.type === 'agst' && b.ref).map((b: any) => String(b.ref))))];
      const { data: SI } = refs.length ? await admin.from('docs').select('data').eq('col', 'mat_si').in('data->>no', refs) : { data: [] };
      const EQ = enqOf([...(SI || []).map((x: any) => x.data?.enq), ...R.map((x: any) => x.narration)], (SI || []).flatMap((x: any) => (x.data?.lines || []).map((l: any) => l.name)));
      const total = Math.round(R.reduce((a: number, x: any) => a + (+x.total || 0), 0) * 100) / 100;
      const dd = (d: string) => d ? d.split('-').reverse().map((v, i) => i === 1 ? MON[+v - 1] : v).join('-') : '';
      // invoice column: "Agst Ref <invoice no> – ₹amount"; an advance / new ref / receipt without bill details shows "Unknown – ₹amount" (no number)
      const td = 'style="border:1px solid #ccc;padding:5px 7px;vertical-align:top"', p = (t: string) => `<p style="margin:0 0 12px">${t}</p>`;
      const rows = R.map((x: any, i: number) => `<tr><td ${td}>${i + 1}</td><td ${td}>${E(dd(x.date))}</td><td ${td}>${E(x.no)}</td><td ${td}>${E(party(x))}</td><td ${td}>${(bills(x).length ? bills(x) : [{ type: '', amt: x.total }]).map((b: any) => b.type === 'agst' && b.ref ? `Agst Ref ${E(b.ref)} – ₹${n2(b.amt)}` : `Unknown – ₹${n2(b.amt)}`).join('<br>')}</td><td ${td}>${E(bank(x))}</td><td ${td} align="right">₹${n2(x.total)}</td></tr>`).join('');
      const tbl = `<table style="border-collapse:collapse;font-size:12px;margin:0 0 12px"><tr><th ${td}>Sl</th><th ${td}>Date</th><th ${td}>Receipt No</th><th ${td}>Customer</th><th ${td}>Invoices</th><th ${td}>Received in</th><th ${td}>Amount</th></tr>${rows}<tr><td ${td} colspan="6" align="right"><b>Total</b></td><td ${td} align="right"><b>₹${n2(total)}</b></td></tr></table>`;
      const subject = `Payment Received – ${area} – ${R.length} receipt${R.length === 1 ? '' : 's'} – ₹${n2(total)} – ${enqTxt(EQ)}`;
      const html = `<div style="font-family:Verdana,Arial,sans-serif;font-size:13px;color:#000">` + p(`Dear ${E(toL.map((u: any) => u.name).join(', ') || 'Sir/Madam')},`) +
        p(`The following customer payments have been received for your area <b>${E(area)}</b>.`) + p(`ENQ: ${E(EQ.join(', ') || 'not given')}`) + tbl +
        `<p style="margin:0">Regards,<br>Accounts Department<br>Expert Corporate Solutions</p></div>`;
      const now = new Date().toISOString();
      const invTxt = (x: any) => (bills(x).length ? bills(x) : [{ type: '', amt: x.total }]).map((b: any) => b.type === 'agst' && b.ref ? `Agst Ref ${b.ref} ₹${n2(b.amt)}` : `Unknown ₹${n2(b.amt)}`).join(', ');
      const chatText = `💰 Payment received – ${area} (${R.length} receipt${R.length === 1 ? '' : 's'}, ₹${n2(total)})\n` +
        R.map((x: any, i: number) => `${i + 1}. ${dd(x.date)} · Receipt ${x.no} · ${party(x)} · ${invTxt(x)} · ${bank(x)} · ₹${n2(x.total)}`).join('\n') + `\nENQ: ${EQ.join(', ') || 'not given'}`;
      for (const cid of chatTo) await admin.from('docs').insert({ col: 'chats', id: 'c' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7), data: { from: user.id, to: cid, text: chatText, at: now } });
      let mailed = false;
      if (to.length) {
        const tr = nodemailer.createTransport({ host: 'smtp.gmail.com', port: 465, secure: true, auth: { user: FROM, pass: PASS } });
        await tr.sendMail({ from: { name: 'Accounts Department - Expert Corporate Solutions', address: FROM }, to, cc, subject, html });
        mailed = true;
      }
      const noMail = exAll.filter((u: any) => !ok(u.email)).map((u: any) => u.name);
      // the receipt remembers that it was mailed (shown as "✉ Mailed" in the Receipt List)
      for (const x of R) { const cur = await getDoc('mat_rcpt', x.id); if (cur) await admin.from('docs').update({ data: { ...cur, mailed: { at: now, area, to, mail: mailed, chat: chatTo.length, sends: ((cur.mailed && cur.mailed.sends) || 0) + 1 } } }).eq('col', 'mat_rcpt').eq('id', x.id); }
      return json({ ok: true, mailed, to, cc, n: R.length, chat: chatTo.length, noMail });
    }
    if (!me || me.active === false || me.prRole !== 'admin') return json({ error: 'Only the payment admin can send payment advice mails' }, 403);
    const body = await req.json();
    if (body.action === 'status') return json({ ready: !!PASS, from: FROM });
    if (!PASS) return json({ error: 'mail not set up (add ACCOUNTS_APP_PASSWORD in Supabase)' }, 400);

    const id = String(body.id || '');
    const exp = body.kind === 'exp';
    const { data: r } = await admin.from(exp ? 'pr_expenses' : 'pr_payments').select('*').eq('id', id).maybeSingle();
    if (!r) return json({ error: 'request not found' }, 404);
    // expenses: a Paid request may go without an imported advice (marked Paid by hand) – the mail then shows the request's own details
    if (r.status !== 'Paid' || (!r.advice && !exp)) return json({ error: r.status !== 'Paid' ? 'request is not Paid' : 'request is not Paid with an advice' }, 400);
    const manual = !r.advice;
    if (manual) { const pd = r.paid_at ? new Date(+r.paid_at || r.paid_at) : null; r.advice = { amt: +r.amount || 0, ben: r.paid_to || '', ref: '', rem: r.purpose || '', st: 'Paid', dt: pd && !isNaN(+pd) ? pd.toISOString().slice(0, 10) : '' }; }
    const sentKey = id + '_' + String(r.advice.ref || 'manual');
    const prev = await getDoc('advmail', sentKey);
    if (prev && !body.resend) return json({ ok: true, already: true });

    const u = r.requester_id ? await getDoc('users', r.requester_id) : null;
    const to = u && ok(u.email) ? String(u.email).trim() : '';
    if (!to) return json({ error: 'requester has no mail ID' }, 400);
    const m = u?.prManagerId ? await getDoc('users', u.prManagerId) : null;
    // expense mails: To the requester, CC only their manager – nobody else; a manager's own request goes to them alone (Santhosh, 03-12-2026)
    const cc = exp ? ((u?.prRole === 'manager' || !m || !ok(m.email) || String(m.email).trim().toLowerCase() === to.toLowerCase()) ? [] : [String(m.email).trim()])
      : withMust([to], [...(m && ok(m.email) ? [String(m.email).trim()] : []), ...FIXED_CC, ...SUP_CC], FROM);

    const a = r.advice, ben = a.ben || (exp ? r.paid_to : r.supplier) || '';
    const lines: [string, string][] = ([['Amount', n2(a.amt)], ['Beneficiary Name', ben], ["Sender's Name", a.snd || ''], ['Transaction Date', fdate(a.dt)],
      ['Transaction Reference No.', a.ref || ''], ['Remarks', a.rem || ''], ['Transaction Status', a.st || '']] as [string, string][]).filter(([k, v]) => !manual || String(v || '').trim() !== '');
    // what the payment is for: the full PO number when the request has a real one, else the purpose and the request number
    const po = String(r.po || '').trim(), realPo = /\d/.test(po) ? po : '', what = realPo || `${exp ? 'Expense' : (r.purpose || 'Payment')} (${id})`;
    const p = (t: string) => `<p style="margin:0 0 12px">${t}</p>`;
    const mkHtml = (HASPDF: boolean) => `<div style="font-family:Verdana,Arial,sans-serif;font-size:13px;color:#000">` + p(`Dear ${E(u.name || r.req_name || 'Sir/Madam')},`) +
      p(`The payment for your request <b>${E(what)}</b> has been released.`) +
      p([['ENQ', EQ.join(', ') || 'not given'] as [string, string], ...lines].map(([k, v]) => `${E(k)}: ${E(v)}`).join('<br>')) +
      (HASPDF ? p('The payment advice is attached.') : '') +
      `<p style="margin:0">Regards,<br>Accounts Department<br>Expert Corporate Solutions</p></div>`;
    // subject: the same PO number / purpose as the body
    const pm2 = realPo ? (await admin.from('pr_po').select('enq').ilike('po_num', realPo).limit(1).maybeSingle()).data : null;
    const EQ = enqOf([r.enq, pm2?.enq], []);
    const subject = `Payment Done – ${what} – ${ben} – ₹${n2(a.amt)} – ${enqTxt(EQ)}`;
    let pdf = String(body.pdf || ''), fname = String(body.filename || '');
    // no PDF sent with the call (a resend): use the advice PDF saved with the request in storage (pr-files/<kind>/<id>/…_advice_….pdf)
    if (!pdf) {
      const dir = (exp ? 'exp' : 'pay') + '/' + id;
      const { data: L } = await admin.storage.from('pr-files').list(dir, { limit: 100 });
      const f = (L || []).filter((x: any) => /_advice_/i.test(x.name) && +(x.metadata?.size || 0) > 0).sort((a: any, b: any) => String(b.name).localeCompare(String(a.name)))[0];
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
