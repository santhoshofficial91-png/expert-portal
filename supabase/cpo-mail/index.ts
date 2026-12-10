import { createClient } from 'npm:@supabase/supabase-js@2';
import nodemailer from 'npm:nodemailer@6.9.14';

// Daily 10:00 IST (pg_cron, x-cron-key): every customer PO uploaded yesterday (Customer PO Upload, docs 'cpo') goes in ONE mail,
// one box per customer, with all the PO files attached as "<Customer full name>  <PO no>" (Santhosh, 07-12-2026).
// From accounts@. To: finance@ only. CC: every manager except Jayaraj and HR (purchase managers included), sales@, bala@, sam@ and the CRM team.
// Purchase executives do not get it (Santhosh, 08-12-2026).
// 10-12-2026 (Santhosh): 10:30 IST. CC only the managers Karthik, Vignesh, Sundar and Shankar (+ accounts@, sales@, bala@, sam@);
// no executive. Body: one list – PO date, customer PO no, customer, basic and net value, with the product names and quantities
// below each PO (no description, rate or value per product). Files named "<Customer>  <PO no>  Rs <basic value>".
const cors = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type, x-cron-key', 'Access-Control-Allow-Methods': 'POST, OPTIONS' };
const json = (b: unknown, s = 200) => new Response(JSON.stringify(b), { status: s, headers: { ...cors, 'Content-Type': 'application/json' } });
const okMail = (x: unknown) => /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(String(x || '').trim());
const FROM = Deno.env.get('ACCOUNTS_MAIL_USER') || 'accounts@expertcorporatesolutions.com';
const PASS = (Deno.env.get('ACCOUNTS_APP_PASSWORD') || '').replace(/\s+/g, '');
const TO_FIXED = ['finance@expertcorporatesolutions.com'];
const CC_FIXED = ['sales@expertcorporatesolutions.com', 'bala@expertcorporatesolutions.com', 'sam@expertcorporatesolutions.com', 'accounts@expertcorporatesolutions.com'];
const CC_MGR = /^(karthik|vignesh|sundar|shankar|divakar)\b/i;   // only these managers (Divakar added 10-12-2026)
const FIRST_DAY = '2026-12-07';       // POs uploaded from this day on
const url = Deno.env.get('SUPABASE_URL')!;
const admin = createClient(url, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!);
const IST = 330 * 60000, istDay = (t: number) => new Date(t + IST).toISOString().slice(0, 10);
const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const fd = (d: string) => { const [y, m, dd] = String(d || '').split('-'); return y && m ? `${dd}-${MON[+m - 1]}-${y}` : String(d || ''); };
const n2 = (n: number) => (+n || 0).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const esc = (s: unknown) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]!));
const normName = (s: unknown) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
// same rule as the app: "<Customer full name>  <PO no>" ("/" and other characters a file name cannot have become "-")
const cpoFileName = (cust: string, po: string, ext: string) => (String(cust || 'Customer').replace(/[^\w !\-.()&,+@']+/g, '-').replace(/\s+/g, ' ').trim().slice(0, 90) + '  ' + String(po || '').replace(/[^\w\-.()]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) + ext);
const all = async (col: string) => { const out: any[] = []; let last = ''; for (;;) { let q = admin.from('docs').select('id,data').eq('col', col).order('id').limit(1000); if (last) q = q.gt('id', last); const { data, error } = await q; if (error) throw new Error(col + ': ' + error.message); out.push(...(data || [])); if (!data || data.length < 1000) break; last = data[data.length - 1].id; } return out; };
const cpoKey = (s: unknown) => { const k = String(s || '').toUpperCase().replace(/\s*\b(DT|DTD|DATED|DATE)\b[\s.:-]*\d.*$/, '').replace(/[^0-9A-Z]/g, '').replace(/^0+/, ''); return k.length >= 4 && /\d/.test(k) ? k : ''; };
const first = (s: unknown) => normName(s).split(' ')[0] || '';

// ids: the POs ticked in the app (Admin / Sub Admin, "Send mail"): sent whatever their day and whether mailed before (Santhosh 10-12-2026)
async function run(dry: boolean, day?: string, preview = false, ids: string[] | null = null, byName = '') {   // preview (dry only): show the mail for POs already mailed too
  const today = istDay(Date.now()), D = day || istDay(Date.now() - 864e5);
  const P = (await all('cpo')).map((r) => ({ ...r.data, id: r.id }))
    .filter((d) => ids ? ids.includes(d.id) : true).filter((d) => ids ? true : (!d.mailed || (dry && preview)) && String(d.at || '') && istDay(Date.parse(d.at)) <= D && istDay(Date.parse(d.at)) >= FIRST_DAY && istDay(Date.parse(d.at)) < today);
  if (!P.length) return { ok: true, sent: 0, note: ids ? 'no PO found' : 'no customer PO uploaded ' + fd(D) };
  const U = (await all('users')).map((r) => ({ ...r.data, id: r.id })).filter((u) => u.active !== false), UB = new Map(U.map((u) => [u.id, u]));
  const mgrs = U.filter((u) => u.role === 'Manager' && CC_MGR.test(String(u.name || '').trim()) && okMail(u.email));
  const to = [...TO_FIXED];
  const team = mgrs.map((u) => String(u.email).trim());
  const skip = new Set(to.map((x) => x.toLowerCase()));   // accounts@ (the sender) stays in CC too (Santhosh 10-12-2026)
  const cc = [...new Map([...team, ...CC_FIXED].filter((x) => !skip.has(x.toLowerCase())).map((x) => [x.toLowerCase(), x])).values()];
  // SO numbers from the Sales Orders imported from Tally (Reference No. = customer PO no)
  const SO = (await all('mat_so')).map((r) => r.data).map((so) => [cpoKey((so.xi && so.xi.refNo) || so.ref || so.refNo || ''), so]).filter((x) => x[0]);
  const soOf = (d: any) => { const k = cpoKey(d.poNo); if (!k) return ''; const h = SO.filter(([sk, so]: any) => sk === k || (k.length >= 6 && sk.length >= 6 && (sk.includes(k) || k.includes(sk)) && first(so.party) === first(d.customer))).map((x: any) => x[1]);
    const s = h.filter((so: any) => first(so.party) === first(d.customer)); return [...new Set((s.length ? s : h).map((so: any) => so.no))].join(', '); };
  // files, renamed "<Customer>  <PO no>"
  const att: any[] = [], miss: string[] = [];
  for (const d of P) {
    const { data: L } = await admin.storage.from('pr-files').list('cpo/' + d.id, { limit: 20, sortBy: { column: 'created_at', order: 'asc' } });
    const f = (L || []).filter((x: any) => x.name && x.id);
    if (!f.length) { miss.push(d.poNo); continue; }
    for (let i = 0; i < f.length; i++) { const ext = (f[i].name.match(/\.\w+$/) || [''])[0];
      const { data: b, error } = await admin.storage.from('pr-files').download('cpo/' + d.id + '/' + f[i].name); if (error || !b) { miss.push(d.poNo); continue; }
      let nm = cpoFileName(d.customer, d.poNo, '  Rs ' + n2(+d.basic || 0).replace(/,/g, '') + (f.length > 1 ? ' (' + (i + 1) + ')' : '') + ext); while (att.some((a) => a.filename === nm)) nm = nm.replace(/(\.\w+)?$/, ' (2)$1');
      att.push({ filename: nm, content: new Uint8Array(await b.arrayBuffer()), size: b.size }); }
  }
  // one box per customer
  const byC = new Map<string, any[]>(); P.sort((a, b) => String(a.customer).localeCompare(String(b.customer)) || String(a.poDate).localeCompare(String(b.poDate))).forEach((d) => { const k = normName(d.customer); (byC.get(k) || byC.set(k, []).get(k)!).push(d); });
  const td = 'style="border:1px solid #c9ced6;padding:6px 8px;vertical-align:top"', tdr = 'style="border:1px solid #c9ced6;padding:6px 8px;text-align:right;vertical-align:top;white-space:nowrap"', th = 'style="border:1px solid #c9ced6;padding:6px 8px;background:#eef2f7;text-align:left;white-space:nowrap"';
  let gB = 0, gN = 0, ix = 0;
  const L = [...byC.values()].flat();
  const rows = L.map((d) => { gB += +d.basic || 0; gN += +d.net || 0; ix++;
    const prods = (d.lines || []).map((l: any) => `${esc(l.name || '')} – <b>${l.qty ?? ''} ${esc(l.unit || '')}</b>`).join('<br>') || '—';
    // about 1 inch of blank space before each next PO, so the POs of different customers are not read as one (Santhosh 10-12-2026)
    return `${ix > 1 ? `<tr><td colspan="6" style="height:72px;line-height:72px;font-size:1px;border:none;border-left:0;border-right:0;padding:0">&nbsp;</td></tr><tr><th ${th}>#</th><th ${th}>PO Date</th><th ${th}>Customer PO No</th><th ${th}>Customer</th><th ${th}>PO Value (Basic)</th><th ${th}>PO Value (with GST)</th></tr>` : ''}<tr><td ${td}>${ix}</td><td ${td}>${fd(d.poDate)}</td><td ${td}><b>${esc(d.poNo)}</b></td><td ${td}>${esc(d.customer)}</td><td ${tdr}>₹${n2(+d.basic || 0)}</td><td ${tdr}>${+d.net ? '₹' + n2(+d.net) : '—'}</td></tr><tr><td ${td}></td><td ${td} colspan="5"><span style="color:#555">Products:</span><br>${prods}</td></tr>`; }).join('');
  const boxes = `<table style="border-collapse:collapse;font-size:12px;width:100%;font-family:Verdana,Arial,sans-serif"><thead><tr><th ${th}>#</th><th ${th}>PO Date</th><th ${th}>Customer PO No</th><th ${th}>Customer</th><th ${th}>PO Value (Basic)</th><th ${th}>PO Value (with GST)</th></tr></thead><tbody>${rows}<tr><td colspan="6" style="height:36px;line-height:36px;font-size:1px;border:none;padding:0">&nbsp;</td></tr><tr><td ${td} colspan="4"><b>Total – ${L.length} PO${L.length === 1 ? '' : 's'}</b></td><td ${tdr}><b>₹${n2(gB)}</b></td><td ${tdr}><b>${gN ? '₹' + n2(gN) : '—'}</b></td></tr></tbody></table>`;
  const days = [...new Set(P.map((d) => istDay(Date.parse(d.at || '') || Date.now())))].sort(), dl = days.length > 1 ? fd(days[0]) + ' to ' + fd(days[days.length - 1]) : fd(days[0]);
  const subject = `Customer POs uploaded on ${dl} – ${P.length} PO${P.length === 1 ? '' : 's'}, ${byC.size} customer${byC.size === 1 ? '' : 's'}`;
  const html = (part: string, files: any[]) => `<div style="font-family:Verdana,Arial,sans-serif;font-size:14px;color:#1d2433;max-width:1100px"><p>Dear All,</p><p>Please find below the customer purchase orders uploaded in ExpertOne on ${dl}: <b>${P.length} PO${P.length === 1 ? '' : 's'}</b> from <b>${byC.size} customer${byC.size === 1 ? '' : 's'}</b>, basic value <b>₹${n2(gB)}</b>${gN ? ', net value <b>₹' + n2(gN) + '</b>' : ''}. ${part}</p>${boxes}${miss.length ? `<p style="color:#b42318">File not found for: ${esc(miss.join(', '))}.</p>` : ''}<p style="color:#667085;font-size:12px">Attached (${files.length}): ${esc(files.map((a) => a.filename).join(' · '))}</p><p>Regards,<br>Accounts Department<br>Expert Corporate Solutions</p></div>`;
  // Gmail takes about 25 MB a mail: more files go in parts
  const parts: any[][] = [[]]; let sz = 0; for (const a of att) { if (sz + a.size > 18e6 && parts[parts.length - 1].length) { parts.push([]); sz = 0; } parts[parts.length - 1].push(a); sz += a.size; }
  if (dry) return { ok: true, dry: true, html: html('All the PO files are attached.', att), day: D, pos: P.map((d) => d.customer + ' · ' + d.poNo), to, cc, files: att.map((a) => a.filename), parts: parts.length, subject, miss };
  if (!PASS) return { error: 'accounts@ mail is not set up (ACCOUNTS_APP_PASSWORD)' };
  const tr = nodemailer.createTransport({ host: 'smtp.gmail.com', port: 465, secure: true, auth: { user: FROM, pass: PASS } });
  for (let i = 0; i < parts.length; i++) {
    const pt = parts.length > 1 ? `This is mail ${i + 1} of ${parts.length} (the PO files are split over ${parts.length} mails).` : 'All the PO files are attached.';
    await tr.sendMail({ from: { name: 'Accounts Department - Expert Corporate Solutions', address: FROM }, to, cc, subject: subject + (parts.length > 1 ? ` (${i + 1}/${parts.length})` : ''), html: html(pt, parts[i]), attachments: parts[i].map((a) => ({ filename: a.filename, content: a.content })) });
  }
  const at = new Date().toISOString();
  for (const d of P) { const { data } = await admin.from('docs').select('data').eq('col', 'cpo').eq('id', d.id).maybeSingle(); if (data?.data) await admin.from('docs').update({ data: { ...data.data, mailed: { at, to: to.length, cc: cc.length, by: byName || 'Automatic', sends: ((data.data.mailed && data.data.mailed.sends) || 1) + (data.data.mailed ? 1 : 0) } } }).eq('col', 'cpo').eq('id', d.id); }
  await admin.from('docs').upsert({ col: 'activity', id: 'a_cpo_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6), data: { at, by: 'auto', byName: byName || 'Automatic', action: 'Sales', detail: `${ids ? 'Customer PO mail sent by ' + byName : 'Daily customer PO mail'}: ${P.length} PO(s) of ${dl} to ${to.join(', ')}` } });
  return { ok: true, sent: P.length, mails: parts.length, files: att.length, to, cc };
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors });
  try {
    const b = await req.json().catch(() => ({}));
    const ck = req.headers.get('x-cron-key');
    if (!ck) {   // from the app: an Admin or Sub Admin sends the ticked POs
      const tok = (req.headers.get('authorization') || '').replace(/^Bearer\s+/i, ''); if (!tok) return json({ error: 'Please sign in again.' }, 401);
      const { data: au } = await admin.auth.getUser(tok); if (!au?.user) return json({ error: 'Please sign in again.' }, 401);
      const { data: me } = await admin.from('docs').select('data').eq('col', 'users').eq('id', au.user.id).maybeSingle();
      const u = me?.data || {}; if (u.active === false || !['Admin', 'Sub Admin'].includes(u.role)) return json({ error: 'Only Admin and Sub Admins can send this mail.' }, 403);
      const ids = Array.isArray(b.ids) ? b.ids.map(String).slice(0, 60) : []; if (!ids.length) return json({ error: 'Tick the POs first.' }, 400);
      return json(await run(false, undefined, false, ids, u.name || 'Admin'));
    }
    const { data: k } = await admin.from('app_secrets').select('v').eq('k', 'mail_cron').maybeSingle(); if (!k || k.v !== ck) return json({ error: 'Bad key' }, 401);
    return json(await run(b.dry === true, typeof b.day === 'string' ? b.day : undefined, b.preview === true));
  } catch (e) { return json({ error: (e as Error).message }, 500); }
});
