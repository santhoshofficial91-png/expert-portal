import { createClient } from 'npm:@supabase/supabase-js@2';
import nodemailer from 'npm:nodemailer@6.9.14';

// Inward Request → Stock Received mail (Santhosh 12-12-2026).
// When the inward team (Jayaraj, Saikaran) or the Admin saves "Stock Received", this mails what came in:
// From saikaran@ (SAIKARAN_APP_PASSWORD; delivery@ if it is not set), To the executive who sent the request,
// CC their manager, sam@, accounts@, bala@, Jayaraj and delivery@. Verdana. The mail time is saved on the request (mail).
const cors = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type', 'Access-Control-Allow-Methods': 'POST, OPTIONS' };
const json = (b: unknown, s = 200) => new Response(JSON.stringify(b), { status: s, headers: { ...cors, 'Content-Type': 'application/json' } });
const E = (s: unknown) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]!));
const ok = (x: unknown) => /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(String(x || '').trim());
const low = (x: string) => String(x || '').trim().toLowerCase();
const SAI = 'saikaran@expertcorporatesolutions.com', SAI_PASS = (Deno.env.get('SAIKARAN_APP_PASSWORD') || '').replace(/\s+/g, '');
const DLV = 'delivery@expertcorporatesolutions.com', DLV_PASS = (Deno.env.get('DELIVERY_APP_PASSWORD') || '').replace(/\s+/g, '');
const TEAM = ['74d4815e-c232-48cd-9cea-dfaa56a21e48', 'db4498a1-51a1-460a-b24a-e58cfc0aa615'];   // Jayaraj, Saikaran
const JAYARAJ = '74d4815e-c232-48cd-9cea-dfaa56a21e48';
const MUST_CC = ['sam@expertcorporatesolutions.com', 'accounts@expertcorporatesolutions.com', 'bala@expertcorporatesolutions.com', DLV];
const url = Deno.env.get('SUPABASE_URL')!;
const admin = createClient(url, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!);
const getDoc = async (col: string, id: string) => (await admin.from('docs').select('data').eq('col', col).eq('id', id).maybeSingle()).data?.data ?? null;
const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const fd = (d: string) => { const m = /^(\d{4})-(\d\d)-(\d\d)/.exec(d || ''); return m ? `${m[3]}-${MON[+m[2] - 1]}-${m[1]}` : (d || ''); };
const when = (iso: string) => new Date(iso || Date.now()).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', hour12: true });
const r2 = (n: number) => Math.round((+n || 0) * 100) / 100;

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors });
  try {
    const caller = createClient(url, Deno.env.get('SUPABASE_ANON_KEY')!, { global: { headers: { Authorization: req.headers.get('Authorization') ?? '' } } });
    const { data: { user } } = await caller.auth.getUser();
    if (!user) return json({ error: 'Not signed in' }, 401);
    const me = await getDoc('users', user.id);
    if (!me || me.active === false || !(me.role === 'Admin' || TEAM.includes(user.id))) return json({ error: 'Only the inward team and the Admin send this mail' }, 403);
    const body = await req.json().catch(() => ({}));
    const id = String(body.id || ''), r = await getDoc('inw', id);
    if (!r) return json({ error: 'Inward request not found' }, 404);
    if (r.status !== 'Received') return json({ error: 'The stock is not marked received yet' }, 400);
    const [from, pass] = SAI_PASS ? [SAI, SAI_PASS] : [DLV, DLV_PASS];
    if (!pass) return json({ error: 'Mail not set up: add SAIKARAN_APP_PASSWORD in Supabase' }, 400);
    const ex = r.by ? await getDoc('users', r.by) : null, mg = ex?.managerId ? await getDoc('users', ex.managerId) : null, jr = await getDoc('users', JAYARAJ);
    const mgMail = mg && mg.active !== false && ok(mg.email) ? String(mg.email).trim() : '';
    const to = ok(ex?.email) ? [String(ex.email).trim()] : mgMail ? [mgMail] : [];
    if (!to.length) return json({ error: 'No mail ID for the executive who sent the request (add it in Users)' }, 400);
    // the sales executive the stock is for and their manager (Santhosh 12-12-2026)
    const se = r.salesEx ? await getDoc('users', r.salesEx) : null, sm = se?.managerId ? await getDoc('users', se.managerId) : null;
    const seMails = [se, sm].filter((u: any) => u && u.active !== false && ok(u.email)).map((u: any) => String(u.email).trim());
    const skip = new Set([...to, from].map(low));
    const cc = [...new Map([mgMail, ...seMails, ok(jr?.email) ? String(jr.email).trim() : '', ...MUST_CC].filter((x) => ok(x) && !skip.has(low(x))).map((x) => [low(x), x])).values()];
    const L = (r.lines || []) as any[], rc = r.rcv || {}, rcvBy = rc.by ? await getDoc('users', rc.by) : null;
    const enq = r.enq || [...new Set(L.map((l) => l.enq).filter(Boolean))].join(', ');
    const TD = 'border:1px solid #bfc5cc;padding:5px 9px;font-family:Verdana,Arial,sans-serif;font-size:12px', TH = TD + ';background:#1f3a5f;color:#fff;text-align:left';
    const short = L.filter((l) => r2(l.rcvQty) !== r2(l.qty));
    const tbl = `<table cellspacing="0" cellpadding="0" style="border-collapse:collapse;margin:0 0 14px"><tr>${['Sl', 'Product', 'ENQ', 'Sent qty', 'Received qty', 'Difference', 'Master cartons'].map((h, i) => `<th style="${TH}${i >= 3 ? ';text-align:right' : ''}">${h}</th>`).join('')}</tr>` +
      L.map((l, i) => { const df = r2((+l.rcvQty || 0) - (+l.qty || 0)); return `<tr><td style="${TD}">${i + 1}</td><td style="${TD}">${E(l.name)}</td><td style="${TD}">${E(l.enq || '-')}</td><td style="${TD};text-align:right">${E(l.qty)} ${E(l.unit || '')}</td><td style="${TD};text-align:right"><b>${E(l.rcvQty)}</b> ${E(l.unit || '')}</td><td style="${TD};text-align:right;${df ? 'color:#b42318;font-weight:bold' : ''}">${df ? (df > 0 ? '+' : '') + df : '-'}</td><td style="${TD};text-align:right">${E(l.ctn || '-')}</td></tr>`; }).join('') + '</table>';
    const kv = [['Inward request', r.no], ['Supplier', r.supName], ['PO number', r.poNo], ['ENQ', enq || 'not given'], ['From → To', `${r.from || ''} → ${r.to || ''}`], [r.mode === 'Courier' ? 'Courier' : 'Transporter', r.carrier], ['LR number', r.lrNo], ['Mobile', r.mobile],
      ['Sales executive', se?.name || ''], ['Received on', when(rc.at)], ['Received by', rcvBy?.name || ''], ['Master cartons received', rc.ctn], ['Remarks', rc.remarks],
      ...[['door', 'Door delivery charges'], ['transport', 'Transport charges'], ['other', 'Other charges']].filter(([k]) => +(rc.charges || {})[k] > 0).map(([k, lab]) => [lab, 'Rs ' + (+rc.charges[k]).toLocaleString('en-IN', { minimumFractionDigits: 2 })])].filter(([, v]) => String(v || '').trim());
    const html = `<div style="font-family:Verdana,Arial,sans-serif;font-size:13px;color:#000"><p style="margin:0 0 12px">Dear ${E(ex?.name || 'Team')},</p>` +
      `<p style="margin:0 0 12px">The stock below from <b>${E(r.supName)}</b> (${E(r.poNo)}) has reached <b>${E(r.to || 'our office')}</b> and is received on <b>${E(when(rc.at))}</b>.${short.length ? ' <b style="color:#b42318">Some quantities differ from what was sent – please check.</b>' : ''}</p>` +
      `<p style="margin:0 0 12px">${kv.map(([k, v]) => `${E(k)}: <b>${E(v)}</b>`).join('<br>')}</p>` + tbl +
      `<p style="margin:0">Regards,<br>${E(me.name || 'Inward Team')}<br>Inward / Delivery Team<br>Expert Corporate Solutions</p></div>`;
    const subject = `Stock Received – ${r.no} – ${r.poNo} – ${r.supName}${enq ? ' – ENQ ' + enq : ''}`;
    await nodemailer.createTransport({ host: 'smtp.gmail.com', port: 465, secure: true, auth: { user: from, pass } })
      .sendMail({ from: { name: from === SAI ? 'Saikaran - Expert Corporate Solutions' : 'Delivery Team - Expert Corporate Solutions', address: from }, to, cc, subject, html });
    const at = new Date().toISOString(), cur = await getDoc('inw', id);
    await admin.from('docs').update({ data: { ...cur, mail: { at, from, to, cc, by: user.id, sends: ((cur?.mail?.sends as number) || 0) + 1 } } }).eq('col', 'inw').eq('id', id);
    return json({ ok: true, from, to, cc });
  } catch (e) { return json({ error: String((e as Error).message ?? e) }, 500); }
});
