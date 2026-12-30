import { createClient } from 'npm:@supabase/supabase-js@2';

// CRM vendor PO → ExpertOne PO request (Santhosh 30-12-2026).
// Prabu's Expert Sales CRM posts each approved vendor PO here (signed with CRM_PO_SECRET). It becomes a PO request
// (docs col 'por', status Pending = with Hariharan) in the name of the person who raised it in the CRM, and the usual
// request mail goes to accounts2@ / accounts3@. Hariharan raises it in Tally and attaches the Tally PO as today.
// Nothing else changes: the manual PO request, PO Master, payments are not touched by this function.
// A CRM PO that matches a request already made by hand (same supplier + PO number, or the same items, qty, rate and total)
// makes no new request: it is listed as "Already requested" with that request's number.
// Off until app_secrets crm_po_enabled = 'on' (503 when off).
const url = Deno.env.get('SUPABASE_URL')!;
const admin = createClient(url, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!);
const json = (b: unknown, s = 200) => new Response(JSON.stringify(b), { status: s, headers: { 'Content-Type': 'application/json' } });
const enc = new TextEncoder();
const hex = (b: ArrayBuffer) => [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, '0')).join('');
const same = (a: string, b: string) => { if (a.length !== b.length) return false; let r = 0; for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i); return r === 0; };
const T = (v: unknown) => String(v ?? '').trim();
// same keys as porSigOf in the app (outstanding/index.html)
const porK = (s: unknown) => String(s ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '');
function sigOf(p: any): string[] {
  const g = porK(p.vendor?.gstin), sups = [...(g.length === 15 ? ['G' + g] : []), ...(porK(p.vendor?.name).length >= 3 ? ['N' + porK(p.vendor?.name).slice(0, 24)] : [])];
  const no = porK(p.po_number), tot = Math.round(+p.grand_total || 0);
  const L = (p.items || []).map((l: any) => `${+(+l.quantity || 0).toFixed(2)}@${+(+l.rate || 0).toFixed(2)}`).sort().join(',');
  const out: string[] = [];
  sups.forEach((s) => { if (no.length >= 3) out.push('N:' + s + '|' + no); if (tot > 0 && L) out.push('C:' + s + '|' + tot + '|' + L); });
  if (tot > 0 && L) out.push('L:' + tot + '|' + L);   // items + total, any supplier spelling
  return out;
}
const supsOf = (p: any) => { const g = porK(p.vendor?.gstin), n = porK(p.vendor?.name); return [...(g.length === 15 ? ['G' + g] : []), ...(n.length >= 3 ? ['N' + n.slice(0, 24)] : [])]; };
const tail = (k: string) => k.startsWith('C:') ? k.slice(k.indexOf('|') + 1) : k.startsWith('L:') ? k.slice(2) : '';
const istToday = () => new Date(Date.now() + 330 * 60000).toISOString().slice(0, 10);

Deno.serve(async (req) => {
  try {
    if (req.method !== 'POST') return json({ ok: false, error: 'POST only' }, 405);
    const sw = (await admin.from('app_secrets').select('v').eq('k', 'crm_po_enabled').maybeSingle()).data?.v;
    if (sw !== 'on') return json({ ok: false, error: 'Switched off in ExpertOne' }, 503);
    const key = Deno.env.get('CRM_PO_SECRET') || '';
    if (!key) return json({ ok: false, error: 'Switched off in ExpertOne' }, 503);
    const raw = await req.text(), ts = req.headers.get('x-crm-ts') || '', sign = (req.headers.get('x-crm-sign') || '').toLowerCase();
    const k = await crypto.subtle.importKey('raw', enc.encode(key), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    const good = hex(await crypto.subtle.sign('HMAC', k, enc.encode(ts + '.' + raw)));
    if (!/^\d+$/.test(ts) || Math.abs(Date.now() / 1000 - Number(ts)) > 300 || !same(good, sign)) return json({ ok: false, error: 'Bad signature' }, 403);
    let p: any; try { p = JSON.parse(raw); } catch { return json({ ok: false, error: 'Body is not JSON' }, 422); }
    const id = T(p.crm_po_id), ver = Math.max(1, parseInt(p.version) || 1);
    const miss = [!id && 'crm_po_id', !T(p.po_number) && 'po_number', !T(p.vendor?.name) && 'vendor name',
      !(Array.isArray(p.items) && p.items.length) && 'items', !(+p.grand_total > 0) && 'grand_total'].filter(Boolean);
    if (miss.length) return json({ ok: false, error: 'Missing: ' + miss.join(', ') }, 422);
    const crm = { crm_po_id: id, version: ver, po_number: T(p.po_number), po_date: T(p.po_date), expected_delivery: T(p.expected_delivery),
      payment_terms: T(p.payment_terms), payment_mode: T(p.payment_mode), vendor: p.vendor || {}, so: T(p.sales_order_number), enq: T(p.enquiry_number),
      customer: T(p.customer), items: (p.items || []).slice(0, 200), sub_total: +p.sub_total || 0, gst_total: +p.gst_total || 0, grand_total: +p.grand_total || 0,
      raised_by: T(p.raised_by), raised_by_email: T(p.raised_by_email), approved_by: T(p.approved_by), approved_at: T(p.approved_at) };
    const sig = sigOf(p), now = new Date().toISOString();
    const prev = (await admin.from('crm_po_in').select('*').eq('crm_po_id', id).maybeSingle()).data;
    const porNo = async (pid: string | null) => pid ? ((await admin.from('docs').select('data').eq('col', 'por').eq('id', pid).maybeSingle()).data?.data?.no || '') : '';

    // known CRM PO: same or lower version → nothing changes
    if (prev && ver <= prev.version) return json({ ok: true, number: (await porNo(prev.por_id)) || prev.po_number });
    if (prev) {
      // higher version: update the request made from it, unless Hariharan has raised the PO already
      const d = prev.por_id ? (await admin.from('docs').select('data').eq('col', 'por').eq('id', prev.por_id).maybeSingle()).data?.data : null;
      if (!d || prev.status === 'Already requested' || d.status === 'PO Raised' || !d.crm) {
        await admin.from('crm_po_in').update({ version: ver, payload: p, status: prev.status === 'Already requested' ? prev.status : 'Not updated',
          note: d && d.status === 'PO Raised' ? 'Changed in the CRM after the PO was raised in Tally' : prev.note, updated_at: now }).eq('crm_po_id', id);
        if (d && d.status === 'PO Raised') return json({ ok: false, error: `PO already raised in Tally (${d.poNo || d.no}). Ask Accounts.` }, 422);
        return json({ ok: true, number: (await porNo(prev.por_id)) || prev.po_number });
      }
      const nd = { ...d, crm, sig: [...new Set(sig)], log: [...(d.log || []), { at: now, by: d.by || 'crm', what: `Updated from the CRM (version ${ver})` }] };
      const u = await admin.from('docs').update({ data: nd }).eq('col', 'por').eq('id', d.id); if (u.error) throw u.error;
      await admin.from('crm_po_in').update({ version: ver, payload: p, po_number: crm.po_number, status: 'Updated', updated_at: now }).eq('crm_po_id', id);
      return json({ ok: true, number: d.no });
    }

    // new CRM PO: was it requested by hand already? (same supplier + PO number, or the same items, qty, rate and total)
    // the items rule is only against requests made by hand: two CRM POs are two orders (different CRM ids)
    const N = sig.filter((s) => s.startsWith('N:')), TL = new Set(sig.map(tail).filter(Boolean)), SU = supsOf(p);
    const supOk = (k: string) => { const ms = k.slice(2, k.indexOf('|')); return SU.includes(ms) || (ms[0] === 'N' && SU.some((x) => x[0] === 'N' && x.slice(1, 9) === ms.slice(1, 9))) || (ms[0] === 'G' && !SU.some((x) => x[0] === 'G')); };
    const { data: P0 } = await admin.from('docs').select('id,data').eq('col', 'por');
    const hit = (P0 || []).map((r: any) => r.data).filter((d: any) => d && d.status !== 'Rejected' && Array.isArray(d.sig) &&
      d.sig.some((s: string) => N.includes(s) || (d.src !== 'crm' && s.startsWith('C:') && TL.has(tail(s)) && supOk(s)))).sort((a: any, b: any) => String(a.at || '').localeCompare(String(b.at || '')))[0];
    if (hit) {
      await admin.from('crm_po_in').insert({ crm_po_id: id, version: ver, po_number: crm.po_number, payload: p, por_id: hit.id, status: 'Already requested',
        note: `Already requested by hand as ${hit.no}` });
      return json({ ok: true, number: hit.no, note: `Already requested in ExpertOne as ${hit.no}` });
    }

    // who raised it: CRM login email (crm_login), else the exact user name
    const { data: U0 } = await admin.from('docs').select('id,data').eq('col', 'users');
    const users = (U0 || []).map((r: any) => ({ id: r.id, ...(r.data || {}) })).filter((u: any) => u.active !== false);
    let by = '';
    if (crm.raised_by_email) { const c = (await admin.from('crm_login').select('user_id').ilike('email', crm.raised_by_email).maybeSingle()).data; if (c) by = c.user_id; }
    if (!by && crm.raised_by) { const nm = crm.raised_by.toLowerCase().replace(/\s+/g, ' '); const m = users.filter((u: any) => String(u.name || '').toLowerCase().replace(/\s+/g, ' ').trim() === nm); if (m.length === 1) by = m[0].id; }
    const bu = users.find((u: any) => u.id === by), mgr = bu ? (bu.managerId || bu.prManagerId || '') : '';
    const pid = 'por_crm_' + id.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 60);
    const doc = { id: pid, no: 'POR/…', date: istToday(), by, mgr, status: 'Pending', at: now, fh: [], sig: [...new Set(sig)], src: 'crm', crm,
      remarks: [`From CRM · PO ${crm.po_number}`, crm.so && 'SO ' + crm.so, crm.enq && 'ENQ ' + crm.enq, !by && crm.raised_by && 'Raised by ' + crm.raised_by].filter(Boolean).join(' · '),
      log: [{ at: now, by: by || 'crm', what: `Requested automatically from the CRM${crm.approved_by ? ' (approved by ' + crm.approved_by + ')' : ''}` }] };
    const ins = await admin.from('docs').insert({ col: 'por', id: pid, data: doc }).select('data').single();
    if (ins.error) {
      const m = /DUP_POR\s+(\S+)/.exec(ins.error.message || '');
      if (m) { await admin.from('crm_po_in').insert({ crm_po_id: id, version: ver, po_number: crm.po_number, payload: p, status: 'Already requested', note: `Already requested by hand as ${m[1]}` }); return json({ ok: true, number: m[1], note: `Already requested in ExpertOne as ${m[1]}` }); }
      throw ins.error;
    }
    const no = ins.data.data.no;
    await admin.from('crm_po_in').insert({ crm_po_id: id, version: ver, po_number: crm.po_number, payload: p, por_id: pid, status: 'Requested', note: by ? '' : 'Raised by not matched to an ExpertOne user' });
    // the usual request mail to accounts2@ / accounts3@ (advice-mail, kind 'porreq', as the server)
    try {
      const ik = (await admin.from('app_secrets').select('v').eq('k', 'mail_cron').maybeSingle()).data?.v;
      const r = await fetch(url + '/functions/v1/advice-mail', { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-internal': ik || '', Authorization: 'Bearer ' + Deno.env.get('SUPABASE_SERVICE_ROLE_KEY'), apikey: Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')! }, body: JSON.stringify({ kind: 'porreq', id: pid }) });
      const j = await r.json().catch(() => ({}));
      if (!j.ok) await admin.from('crm_po_in').update({ note: 'Request mail not sent: ' + (j.error || r.status) }).eq('crm_po_id', id);
    } catch (e) { await admin.from('crm_po_in').update({ note: 'Request mail not sent: ' + String((e as Error).message || e) }).eq('crm_po_id', id); }
    return json({ ok: true, number: no });
  } catch (e) {
    return json({ ok: false, error: String((e as Error)?.message || e).slice(0, 300) }, 500);
  }
});
