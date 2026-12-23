import { createClient } from 'npm:@supabase/supabase-js@2';
import nodemailer from 'npm:nodemailer@6.9.14';
import { ImapFlow } from 'npm:imapflow@1.0.164';

// Delivery Request → invoice:
//  kind 'req': the delivery team asks Accounts (finance@) to raise the invoice. Sent from delivery@ with the SO (PDF made in the app).
//  kind 'inv': Accounts attaches the Tally invoice and replies to that same mail (reply all) from finance@ with the invoice attached.
const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type, x-cron-key',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};
const json = (b: unknown, s = 200) => new Response(JSON.stringify(b), { status: s, headers: { ...cors, 'Content-Type': 'application/json' } });
const E = (s: unknown) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]!));
const ok = (x: unknown) => /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(String(x || '').trim());
const low = (x: string) => String(x || '').trim().toLowerCase();

// Jayaraj's own mail ID in place of delivery@ (Santhosh 12-12-2026): the invoice request goes from jayaraj.scm@ when its app password
// (JAYARAJ_APP_PASSWORD) is set, else from delivery@ (as now); the invoice reply goes back to that same ID. Jayaraj is always in CC.
const JR = 'jayaraj.scm@expertcorporatesolutions.com', JR_PASS = (Deno.env.get('JAYARAJ_APP_PASSWORD') || '').replace(/\s+/g, '');
const DLV0 = 'delivery@expertcorporatesolutions.com', DLV0_PASS = (Deno.env.get('DELIVERY_APP_PASSWORD') || '').replace(/\s+/g, '');
const [DLV_FROM, DLV_PASS] = JR_PASS ? [JR, JR_PASS] : [DLV0, DLV0_PASS];
// for now the invoice reply goes back To the ID the request came from (delivery@ until Jayaraj's password is added), Jayaraj in CC (Santhosh 12-12-2026)
const DLV_TO = DLV_FROM;
// finance@ is the ID the payment mails (send-mail) already use: its app password is the GMAIL_APP_PASSWORD secret
const FIN_FROM = 'finance@expertcorporatesolutions.com', FIN_PASS = (Deno.env.get('FINANCE_APP_PASSWORD') || ((Deno.env.get('GMAIL_USER') || FIN_FROM).toLowerCase() === FIN_FROM ? Deno.env.get('GMAIL_APP_PASSWORD') : '') || '').replace(/\s+/g, '');
const DLV_TEAM = ['74d4815e-c232-48cd-9cea-dfaa56a21e48', 'db4498a1-51a1-460a-b24a-e58cfc0aa615'];
const FIN_ID = '1a526353-236f-4bfe-9312-4f6e7cfc015a';
const DOMAIN = 'expertcorporatesolutions.com';
// internal mails: accounts@, bala@ and sam@ always in CC (left out only when they are the sender or already in To);
// shanmugam@ is NOT in delivery / invoice mails – only in supplier payment advices and receipt mails (Santhosh, 03-12-2026)
// accounts3@ (Hariharan, accounts team) too on the invoice request and the invoice reply (Santhosh, 02-12-2026)
const MUST_CC = ['accounts@expertcorporatesolutions.com', 'accounts3@expertcorporatesolutions.com', 'bala@expertcorporatesolutions.com', 'sam@expertcorporatesolutions.com'];
// Saikaran (delivery) is always in CC of the invoice request and of the invoice sent back (Santhosh 12-12-2026)
const SAI = 'saikaran@expertcorporatesolutions.com';   // whenever Saikaran gets a mail, his manager Jayaraj (JR) is in CC too (Santhosh 12-12-2026)
const withMust = (to: string[], cc: string[], from: string) => { const skip = new Set([...to, from].map((x) => x.toLowerCase())); return [...new Map([...cc, SAI, JR, ...MUST_CC].filter((x) => !skip.has(x.toLowerCase())).map((x) => [x.toLowerCase(), x])).values()]; };

// ENQ numbers for internal mails (subject + body), so every mail of one enquiry can be found by searching its number:
// from the enq fields (e.g. "8617-A, 8380-A", "ENQ-8478") and from the number at the end of each product name (e.g. "Welspun Towel -8617-A")
const enqTok = (v: unknown) => String(v ?? '').toUpperCase().match(/\b\d{4,6}(?:-[A-Z])?\b/g) || [];
const enqTail = (nm: unknown) => { const m = /(?:-|ENQ[\s\-#:]*)\s*(\d{4,6}(?:-[A-Z])?)\s*$/i.exec(String(nm ?? '').trim()); return m ? [m[1].toUpperCase()] : []; };
const enqOf = (fields: unknown[], names: unknown[]) => [...new Set([...fields.flatMap(enqTok), ...names.flatMap(enqTail)])];
const enqTxt = (L: string[]) => L.length ? 'ENQ ' + L.join(', ') : 'ENQ not given';

const url = Deno.env.get('SUPABASE_URL')!;
const admin = createClient(url, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!);
const getDoc = async (col: string, id: string) => (await admin.from('docs').select('data').eq('col', col).eq('id', id).maybeSingle()).data?.data ?? null;
const smtp = (user: string, pass: string) => nodemailer.createTransport({ host: 'smtp.gmail.com', port: 465, secure: true, auth: { user, pass } });
const fdate = (d: string) => { const m = /^(\d{4})-(\d\d)-(\d\d)/.exec(d || ''); return m ? `${m[3]}-${m[2]}-${m[1]}` : (d || ''); };
// the request mail as it sits in finance@'s mailbox: Gmail can give it its own Message-ID on sending, so the reply
// must point at the ID Gmail really stored (else Gmail starts a new thread)
async function findMsg(subject: string, sentId: string) {
  const cl = new ImapFlow({ host: 'imap.gmail.com', port: 993, secure: true, auth: { user: FIN_FROM, pass: FIN_PASS }, logger: false }); cl.on('error', (e: any) => console.log('imap error', e && e.message));
  await cl.connect();
  try {
    const boxes = await cl.list(), all = boxes.find((b: any) => b.specialUse === '\\All')?.path || '[Gmail]/All Mail';
    const lock = await cl.getMailboxLock(all);
    try {
      let uids: number[] = sentId ? ((await cl.search({ header: { 'message-id': sentId } }, { uid: true })) || []) as number[] : [];
      for (const fr of [DLV_FROM, DLV0, JR]) { if (uids.length) break; uids = ((await cl.search({ from: fr, subject }, { uid: true })) || []) as number[]; }
      let best: any = null;
      if (uids.length) for await (const m of cl.fetch(uids.slice(-10), { envelope: true, internalDate: true, headers: ['references'] }, { uid: true })) {
        if (String(m.envelope?.subject || '').trim() !== subject.trim() && !sentId) continue;
        const at = new Date(m.internalDate || 0); if (!best || at > best.at) best = { at, id: m.envelope?.messageId || '', refs: String(m.headers ? new TextDecoder().decode(m.headers) : '').replace(/^references:\s*/i, '').trim() };
      }
      return best;
    } finally { lock.release(); }
  } finally { await cl.logout().catch(() => {}); }
}
const b64 = async (blob: Blob) => { const u8 = new Uint8Array(await blob.arrayBuffer()); let bin = ''; for (let i = 0; i < u8.length; i += 32768) bin += String.fromCharCode(...u8.subarray(i, i + 32768)); return btoa(bin); };

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors });
  try {
    // self-test (server key only): check both Gmail logins, send nothing
    const ck = req.headers.get('x-cron-key');
    if (ck) {
      const { data: s } = await admin.from('app_secrets').select('v').eq('k', 'mail_cron').maybeSingle();
      if (!s || s.v !== ck) return json({ error: 'Bad key' }, 401);
      const fid = new URL(req.url).searchParams.get('find');
      const lst = new URL(req.url).searchParams.get('list');
      if (lst) { const cl = new ImapFlow({ host: 'imap.gmail.com', port: 993, secure: true, auth: { user: FIN_FROM, pass: FIN_PASS }, logger: false }); cl.on('error', (e: any) => console.log('imap error', e && e.message)); await cl.connect(); const out: any[] = [];
        try { const boxes = await cl.list(), all = boxes.find((b: any) => b.specialUse === '\\All')?.path || '[Gmail]/All Mail'; const lock = await cl.getMailboxLock(all);
          try { const uids = (await cl.search({ subject: lst }, { uid: true })) || []; for await (const m of cl.fetch((uids as number[]).slice(-10), { envelope: true, threadId: true, headers: ['in-reply-to', 'references'] }, { uid: true })) out.push({ subj: m.envelope?.subject, from: m.envelope?.from?.[0]?.address, id: m.envelope?.messageId, irt: m.envelope?.inReplyTo, thread: String(m.threadId), h: m.headers ? new TextDecoder().decode(m.headers) : '' }); } finally { lock.release(); } }
        finally { await cl.logout().catch(() => {}); } return json(out); }
      if (fid) { const dd = await getDoc('dlv', fid); const f = dd?.inv ? await findMsg(String(dd.inv.subject || ''), String(dd.inv.msgId || '')) : null; return json({ stored: dd?.inv?.msgId, subject: dd?.inv?.subject, found: f }); }
      const res: Record<string, string> = {};
      for (const [u, p] of [[JR, JR_PASS], [DLV0, DLV0_PASS], [FIN_FROM, FIN_PASS]]) { if (!p) { res[u] = 'password not set'; continue; } try { await smtp(u, p).verify(); res[u] = 'ok'; } catch (e) { res[u] = String((e as Error).message); } }
      return json({ ready: Object.values(res).every((x) => x === 'ok'), res });
    }
    const caller = createClient(url, Deno.env.get('SUPABASE_ANON_KEY')!, { global: { headers: { Authorization: req.headers.get('Authorization') ?? '' } } });
    const { data: { user } } = await caller.auth.getUser();
    if (!user) return json({ error: 'Not signed in' }, 401);
    const me = await getDoc('users', user.id);
    if (!me || me.active === false) return json({ error: 'Not allowed' }, 403);
    const body = await req.json().catch(() => ({}));
    const id = String(body.id || ''), d = await getDoc('dlv', id);
    if (!d) return json({ error: 'Delivery request not found' }, 404);
    const save = async (inv: Record<string, unknown>) => { const cur = await getDoc('dlv', id); await admin.from('docs').update({ data: { ...cur, inv: { ...(cur?.inv || {}), ...inv } } }).eq('col', 'dlv').eq('id', id); };
    const lines = (d.lines || []) as any[];
    const so = d.so ? await getDoc('mat_so', d.so) : null;
    const EQ0 = enqOf([d.enq, ...lines.map((l) => l.enq), so?.enq], [...lines.map((l) => l.name), ...((so?.lines || []) as any[]).filter((l, i) => !lines.length || lines.some((x) => x.li === i || x.name === l.name)).map((l) => l.name)]);
    const tbl = lines.length ? `<table style="border-collapse:collapse;font-size:12px;margin:0 0 12px">` + `<tr>${['Sl', 'Product', 'Qty'].map((h) => `<th style="border:1px solid #ccc;padding:4px 6px">${h}</th>`).join('')}</tr>` +
      lines.map((l, i) => `<tr><td style="border:1px solid #ccc;padding:4px 6px">${i + 1}</td><td style="border:1px solid #ccc;padding:4px 6px">${E(l.name)}</td><td style="border:1px solid #ccc;padding:4px 6px" align="right">${E(l.qty)} ${E(l.unit || '')}</td></tr>`).join('') + '</table>' : '';
    const p = (t: string) => `<p style="margin:0 0 12px">${t}</p>`;

    if (body.kind === 'req') {
      if (!(me.role === 'Admin' || DLV_TEAM.includes(user.id))) return json({ error: 'Only the delivery team can ask for the invoice' }, 403);
      if (!DLV_PASS) return json({ error: 'Delivery mail not set up: add JAYARAJ_APP_PASSWORD (Gmail app password of jayaraj.scm@) in Supabase' }, 400);
      if (d.inv && d.inv.st === 'Invoiced') return json({ error: 'The invoice is already done for this request' }, 400);
      const reqU = d.by ? await getDoc('users', d.by) : null;
      // the delivery team (Jayaraj – manager, Saikaran – executive) is always in CC, with the mail ID saved on their user today (Santhosh, 03-12-2026)
      // the manager of the sales person who raised the request (the area's manager) is in CC too (Santhosh, 03-12-2026)
      const reqM = reqU?.managerId ? await getDoc('users', reqU.managerId) : null;
      const mgrMail = reqM && reqM.active !== false && ok(reqM.email) ? [String(reqM.email).trim()] : [];
      const dlvMails = (await Promise.all(DLV_TEAM.map((id) => getDoc('users', id)))).filter((u: any) => u && u.active !== false && ok(u.email)).map((u: any) => String(u.email).trim());
      const cc = [...new Map([...(reqU && ok(reqU.email) ? [String(reqU.email).trim()] : []), ...mgrMail, ...(ok(me.email) ? [String(me.email).trim()] : []), ...dlvMails, ...String(body.cc || '').split(/[,;\s]+/).filter(ok)]
        .filter((x) => ![low(DLV_FROM), low(DLV0), low(FIN_FROM)].includes(low(x))).map((x) => [low(x), x])).values()].concat([]);
      cc.splice(0, cc.length, ...withMust([FIN_FROM], cc, DLV_FROM));
      const subject = `Invoice Request – ${d.no} – ${d.soNo || 'Without SO'} – ${d.party} – ${enqTxt(EQ0)}`;
      const html = `<div style="font-family:Verdana,Arial,sans-serif;font-size:13px;color:#000">` + p('Dear Accounts Team,') +
        p(`Please raise the invoice for delivery request <b>${E(d.no)}</b>.`) +
        p([['ENQ', EQ0.join(', ') || 'not given'], ['Customer', d.party], ['SO No', d.soNo || 'Without SO'], ['Delivery date', fdate(d.dlvDate)], ['Requested by', reqU?.name || ''], ['Invoice mail ID', d.invMail || ''], ['Delivery address', String(d.ship || '').replace(/\n/g, ', ')], ['Remarks', String(body.remarks || '').trim()]].filter(([, v]) => v).map(([k, v]) => `${E(k)}: ${E(v)}`).join('<br>')) +
        tbl + (body.pdf ? p('The SO is attached for your reference.') : '') + `<p style="margin:0">Regards,<br>${E(me.name || 'Delivery Team')}<br>Delivery Team<br>Expert Corporate Solutions</p></div>`;
      const pdf = String(body.pdf || '');
      if (pdf && pdf.length * 0.75 > 10 * 1024 * 1024) return json({ error: 'SO PDF too big' }, 400);
      const msgId = `<dlv-${id}-${Date.now().toString(36)}@${DOMAIN}>`;
      await smtp(DLV_FROM, DLV_PASS).sendMail({ from: { name: DLV_FROM === JR ? 'Jayaraj - Delivery Team - Expert Corporate Solutions' : 'Delivery Team - Expert Corporate Solutions', address: DLV_FROM }, to: [FIN_FROM], cc, subject, html, messageId: msgId,
        attachments: pdf ? [{ filename: String(body.filename || `SO ${d.soNo || d.no}.pdf`).replace(/[\\/:*?"<>|]+/g, '-').slice(0, 150), content: pdf, encoding: 'base64', contentType: 'application/pdf' }] : [] });
      await save({ st: 'Requested', at: new Date().toISOString(), by: user.id, msgId, subject, from: DLV_FROM, to: [FIN_FROM], cc, remarks: String(body.remarks || '').trim(), html: html.length < 100000 ? html : '' });
      return json({ ok: true, to: FIN_FROM, cc });
    }

    if (body.kind === 'inv') {
      if (!(me.role === 'Admin' || user.id === FIN_ID)) return json({ error: 'Only Accounts can send the invoice' }, 403);
      if (!FIN_PASS) return json({ error: 'Finance mail not set up: the finance@ app password (GMAIL_APP_PASSWORD) was not found in Supabase' }, 400);
      const iv = d.inv || {};
      if (!iv.msgId) return json({ error: 'No invoice request mail for this delivery request' }, 400);
      const dir = 'dlvinv/' + id, { data: FL } = await admin.storage.from('pr-files').list(dir, { limit: 100 });
      // every attached invoice goes in the mail, oldest first (Santhosh 23-12-2026: 4 – 10 invoices for one request)
      const FS = (FL || []).filter((x: any) => x.name && x.id).sort((a: any, b: any) => String(a.name).localeCompare(String(b.name)));
      if (!FS.length) return json({ error: 'Attach the invoice first' }, 400);
      const invNo = String(body.invNo || iv.invNo || '').trim(), nos = invNo.split(/\s*,\s*/).filter(Boolean);
      const atts: any[] = [];
      for (let i = 0; i < FS.length; i++) {
        const f = FS[i], { data: blob } = await admin.storage.from('pr-files').download(dir + '/' + f.name);
        if (!blob) return json({ error: 'Could not open the invoice file ' + f.name }, 500);
        const pdfx = /\.pdf$/i.test(f.name), base = FS.length === nos.length ? `Invoice ${nos[i]}` : FS.length === 1 ? `Invoice ${invNo || d.no}` : `Invoice ${d.no} (${i + 1} of ${FS.length})`;
        atts.push({ filename: base.replace(/[\\/:*?"<>|]+/g, '-').slice(0, 140) + (pdfx ? '.pdf' : (f.name.match(/\.[a-z0-9]+$/i)?.[0] || '')), content: await b64(blob), encoding: 'base64', contentType: blob.type || (pdfx ? 'application/pdf' : 'image/jpeg') });
      }
      if (atts.reduce((a, x) => a + String(x.content).length * 0.75, 0) > 20 * 1024 * 1024) return json({ error: 'The invoices are over 20 MB together – attach smaller files' }, 400);
      // reply all: back to the request's sender (delivery@ for now; Jayaraj in CC) and everyone who was on the request (finance@ itself left out)
      const to = [DLV_TO], cc = withMust(to, [...new Map([...(iv.cc || [])].filter((x: string) => ok(x) && ![low(DLV_TO), low(DLV0), low(FIN_FROM), 'shanmugam@expertcorporatesolutions.com'].includes(low(x))).map((x: string) => [low(x), x])).values()], FIN_FROM);
      const sids = [...new Set([...(Array.isArray(body.siIds) ? body.siIds : []), body.siId].filter(Boolean).map(String))];
      const SIS = (await Promise.all(sids.map((x) => getDoc('mat_si', x)))).filter(Boolean) as any[];
      const si = SIS[0] || null, sl = SIS.flatMap((x) => (x.lines || []) as any[]);
      // Branditude invoices are never mailed to anyone (Santhosh 10-12-2026): the request is marked Invoiced without a mail
      if (si && si.co === 'B') { await save({ st: 'Invoiced', invNo, siId: String(body.siId || ''), invAt: new Date().toISOString(), invBy: user.id, noMail: 'Branditude' }); return json({ ok: true, noMail: true, note: 'Branditude invoice: marked Invoiced, no mail sent' }); }
      const EQ = [...new Set([...enqOf([...SIS.map((x) => x.enq), ...sl.map((l) => l.enq)], sl.map((l) => l.name)), ...EQ0])];
      // same subject as the request (only "Re: " in front) and pointing at the request mail, so Gmail keeps it in one thread
      const subject = /^re:/i.test(iv.subject || '') ? iv.subject : 'Re: ' + (iv.subject || `Invoice Request – ${d.no}`);
      let found: any = null;
      // Gmail sometimes drops the mailbox connection: try twice, each with a time limit; the mail goes out either way
      for (let k = 0; k < 2 && !found; k++) { try { found = await Promise.race([findMsg(String(iv.subject || ''), iv.msgId), new Promise((_, no) => setTimeout(() => no(new Error('mailbox lookup timed out')), 9000))]); } catch (e) { console.log('imap', (e as Error).message); } }
      const parent = (found && found.id) || iv.msgId, refs = [...new Set([...String((found && found.refs) || '').split(/\s+/).filter((x: string) => /^<.+>$/.test(x)), parent])];
      const html = `<div style="font-family:Verdana,Arial,sans-serif;font-size:13px;color:#000">` + p('Dear Delivery Team,') +
        p(`The invoice${nos.length > 1 ? 's' : ''}${invNo ? ' <b>' + E(invNo) + '</b>' : ''} for delivery request <b>${E(d.no)}</b> (${E(d.party)}) ${nos.length > 1 ? 'are' : 'is'} ready.`) + p(`ENQ: ${E(EQ.join(', ') || 'not given')}`) +
        p(atts.length > 1 ? `Invoices attached: <b>${atts.length}</b>.` : 'The invoice is attached for your reference.') + `<p style="margin:0">Regards,<br>${E(me.name || 'Accounts')}<br>Accounts Department<br>Expert Corporate Solutions</p></div>` +
        // the request quoted below, the way Gmail's own Reply All does it
        (iv.html ? `<br><div class="gmail_quote"><div dir="ltr" class="gmail_attr">On ${E(new Date(iv.at || Date.now()).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', weekday: 'short', day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', hour12: true }))}, Delivery Team &lt;${iv.from || DLV0}&gt; wrote:<br></div><blockquote class="gmail_quote" style="margin:0px 0px 0px 0.8ex;border-left:1px solid rgb(204,204,204);padding-left:1ex">${iv.html}</blockquote></div>` : '');
      await smtp(FIN_FROM, FIN_PASS).sendMail({ from: { name: 'Accounts - Expert Corporate Solutions', address: FIN_FROM }, to, cc, subject, html, inReplyTo: parent, references: refs,
        attachments: atts });
      await save({ st: 'Invoiced', invNo, siId: String(body.siId || ''), siIds: sids, files: atts.length, invAt: new Date().toISOString(), invBy: user.id, mailAt: new Date().toISOString(), replyTo: parent, foundInBox: !!found });
      return json({ ok: true, to, cc, threaded: !!found, files: atts.length });
    }
    return json({ error: 'Unknown request' }, 400);
  } catch (e) {
    return json({ error: String((e as Error).message ?? e) }, 500);
  }
});
