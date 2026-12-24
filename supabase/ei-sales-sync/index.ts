import { createClient } from 'npm:@supabase/supabase-js@2';

// Expert Internal → ExpertOne: Sales Orders (Santhosh 24-12-2026).
//  - Signs in to expertinternal.in with the secrets EI_CODE / EI_PWD and reads sales_list.php (every SO, newest first).
//  - Each row goes into public.ei_sales (one row per SO ID). Only new or changed rows are written.
//  - The full Sales Order Profile (sales_profile.php?so=N: sales + billing information, products, purchase / invoice lists)
//    is read for new / changed SOs, and for the older ones a few at a time, until every SO has its details.
//  - An SO no longer in the list is marked is_open = false (kept, not deleted).
//  - Only reads Expert Internal; never changes anything there.
//  - Cron (x-cron-key = app_secrets 'mail_cron') every 5 minutes. From the app: {profile: soId} reads one SO now,
//    {} syncs now (Admin, or ei_team '*').
const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type, x-cron-key',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};
const json = (b: unknown, s = 200) => new Response(JSON.stringify(b), { status: s, headers: { ...cors, 'Content-Type': 'application/json' } });
const BASE = 'https://expertinternal.in/';
const CODE = (Deno.env.get('EI_CODE') || '').trim();
const PWD = Deno.env.get('EI_PWD') || '';
const url = Deno.env.get('SUPABASE_URL')!;
const anon = Deno.env.get('SUPABASE_ANON_KEY')!;
const admin = createClient(url, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!);
const UA = 'Mozilla/5.0 (ExpertOne sales sync)';
const BUDGET_MS = 95_000;          // stop reading profiles after this, so one run stays well inside the time limit
const PROFILES_PER_RUN = 60;

function keepCookies(jar: Map<string, string>, res: Response) {
  const list = (res.headers as any).getSetCookie ? (res.headers as any).getSetCookie() as string[] : [res.headers.get('set-cookie') || ''];
  for (const c of list) { const m = /^\s*([^=;\s]+)=([^;]*)/.exec(c || ''); if (m) jar.set(m[1], m[2]); }
}
const cookieHeader = (jar: Map<string, string>) => [...jar].map(([k, v]) => `${k}=${v}`).join('; ');
async function signIn(): Promise<Map<string, string>> {
  const jar = new Map<string, string>();
  const r1 = await fetch(BASE + 'index.php', { headers: { 'User-Agent': UA }, redirect: 'manual' });
  keepCookies(jar, r1); await r1.arrayBuffer();
  const r2 = await fetch(BASE + 'index.php', {
    method: 'POST', redirect: 'manual', body: new URLSearchParams({ code: CODE, pwd: PWD, login: '' }),
    headers: { 'User-Agent': UA, 'Content-Type': 'application/x-www-form-urlencoded', 'Cookie': cookieHeader(jar), 'Origin': BASE.slice(0, -1), 'Referer': BASE + 'index.php' },
  });
  keepCookies(jar, r2); await r2.arrayBuffer();
  return jar;
}
async function eiGet(jar: Map<string, string>, path: string) {
  const r = await fetch(BASE + path, { headers: { 'User-Agent': UA, 'Cookie': cookieHeader(jar) }, redirect: 'manual' });
  const html = await r.text();
  if (r.status >= 300 && r.status < 400) throw new Error('Expert Internal sign-in failed (sent back to the login page). Check EI_CODE / EI_PWD.');
  if (r.status !== 200) throw new Error('Expert Internal answered HTTP ' + r.status);
  return html;
}

const ENT: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', '#39': "'" };
const clean = (s: string) => s.replace(/<[^>]*>/g, ' ')
  .replace(/&(#x[0-9a-f]+|#\d+|[a-z0-9]+);/gi, (m, e) => e[0] === '#' ? String.fromCodePoint(e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10)) : (ENT[e.toLowerCase()] ?? m))
  .replace(/\s+/g, ' ').trim();
const num = (s: string) => { const n = parseFloat(String(s || '').replace(/[₹,\s]/g, '')); return Number.isFinite(n) ? n : null; };
const dmy = (s: string) => { const m = /(\d{1,2})-(\d{1,2})-(\d{4})/.exec(s || ''); return m ? `${m[3]}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}` : null; };
async function sha(s: string) { const b = await crypto.subtle.digest('SHA-1', new TextEncoder().encode(s)); return [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, '0')).join(''); }

// ---------- list ----------
type Row = { so_id: number; quot_no: string | null; enq_no: string | null; enq_type: string | null; so_date: string | null; company: string | null; products: number | null; branding: string | null; qty: number | null; total: number | null; status: string | null };
function parseList(html: string): Row[] {
  const tb = /<tbody[^>]*>([\s\S]*?)<\/tbody>/i.exec(html); const src = tb ? tb[1] : html;
  const out: Row[] = [], seen = new Set<number>();
  for (const tr of src.split(/<tr[\s>]/i).slice(1)) {
    const td = [...tr.matchAll(/<td[^>]*>([\s\S]*?)<\/td>/gi)].map((m) => clean(m[1]));
    const idm = /sales_profile\.php\?so=(\d+)/.exec(tr); const id = idm ? +idm[1] : parseInt(td[1], 10);
    if (!(id > 0) || seen.has(id) || td.length < 12) continue; seen.add(id);
    out.push({ so_id: id, quot_no: td[2] || null, enq_no: td[3] || null, enq_type: td[4] || null, so_date: dmy(td[5]), company: td[6] || null,
      products: num(td[7]), branding: td[8] || null, qty: num(td[9]), total: num(td[10]), status: td[11] || null });
  }
  return out;
}

// ---------- profile ----------
function parseProfile(html0: string) {
  const html = html0.replace(/<!--[\s\S]*?-->/g, '').replace(/<script[\s\S]*?<\/script>/gi, '');
  // information cards: every "h6 label / h5 value" pair, grouped under the card heading before it (Sales / Billing Information)
  const info: { sec: string; k: string; v: string; link?: string }[] = [];
  let sec = '';
  const re = /<div class="cardhead[^"]*"[^>]*>\s*<h5[^>]*>((?:(?!<\/?h\d)[\s\S])*?)<\/h5>|<h6[^>]*>((?:(?!<\/?h\d)[\s\S])*?)<\/h6>\s*<h5[^>]*>((?:(?!<\/?h\d)[\s\S])*?)<\/h5>/gi;
  for (const m of html.matchAll(re)) {
    if (m[1] !== undefined) { sec = clean(m[1]); continue; }
    const k = clean(m[2]), raw = m[3]; if (!k) continue;
    const lk = /href="\.?\/?([^"]+)"/i.exec(raw);
    info.push({ sec, k, v: clean(raw).replace(/\s*View$/, ''), ...(lk ? { link: BASE + lk[1].replace(/^\.\//, '') } : {}) });
  }
  // tables: heading, columns and rows (the Action column and the footer are left out)
  const tables: { title: string; head: string[]; rows: string[][] }[] = [];
  for (const m of html.matchAll(/<table[^>]*>([\s\S]*?)<\/table>/gi)) {
    const before = html.slice(Math.max(0, (m.index || 0) - 2500), m.index || 0);
    const hs = [...before.matchAll(/<(?:h[2-6]|button|p|label)[^>]*>([\s\S]*?)<\/(?:h[2-6]|button|p|label)>/gi)].map((x) => clean(x[1])).filter((x) => x && !/^(all|search)$/i.test(x));
    const pane = [...before.matchAll(/id="([a-z]+)"\s+role="tabpanel"/gi)].pop();
    const T: Record<string, string> = { details: 'Products', expenses: 'Expenses', estimation: 'Payments' };
    const head = [...(/<thead[^>]*>([\s\S]*?)<\/thead>/i.exec(m[1])?.[1] || '').matchAll(/<th[^>]*>([\s\S]*?)<\/th>/gi)].map((x) => clean(x[1]));
    const body = /<tbody[^>]*>([\s\S]*?)<\/tbody>/i.exec(m[1])?.[1] || '';
    const ai = head.findIndex((h) => /^action$/i.test(h));
    const rows = body.split(/<tr[\s>]/i).slice(1).map((tr) => [...tr.matchAll(/<td[^>]*>([\s\S]*?)<\/td>/gi)].map((x) => clean(x[1]))).filter((r) => r.length).map((r) => ai >= 0 ? r.filter((_, i) => i !== ai) : r);
    const title = (pane && T[pane[1]]) || hs.pop() || 'Table';
    tables.push({ title, head: ai >= 0 ? head.filter((_, i) => i !== ai) : head, rows });
  }
  return { info, tables };
}

async function caller(req: Request): Promise<{ ok: boolean; uid?: string }> {
  const ck = req.headers.get('x-cron-key');
  if (ck) { const { data } = await admin.from('app_secrets').select('v').eq('k', 'mail_cron').maybeSingle(); return { ok: !!data?.v && data.v === ck }; }
  const auth = req.headers.get('authorization') || '';
  if (!/^Bearer\s+/i.test(auth)) return { ok: false };
  const u = createClient(url, anon, { global: { headers: { Authorization: auth } } });
  const { data: user } = await u.auth.getUser(); if (!user?.user) return { ok: false };
  const { data: role } = await u.rpc('my_role');
  const { data: tm } = await admin.from('ei_team').select('ei_name').eq('user_id', user.user.id);
  // + the managers listed in ei_sales_users (Divakar, Sundar, Karthik, Vignesh, Shankar, Prabu, Velkumaran – 24-12-2026)
  const { data: su } = await admin.from('ei_sales_users').select('user_id').eq('user_id', user.user.id).maybeSingle();
  return { ok: role === 'Admin' || (tm || []).some((x: any) => x.ei_name === '*') || !!su, uid: user.user.id };
}

async function saveProfile(jar: Map<string, string>, id: number) {
  const p = parseProfile(await eiGet(jar, 'sales_profile.php?so=' + id));
  if (!p.info.length && !p.tables.length) throw new Error('SO ' + id + ': the profile page could not be read');
  const h = await sha(JSON.stringify(p)), now = new Date().toISOString();
  const { error } = await admin.from('ei_sales').update({ detail: p, detail_hash: h, detail_at: now, updated_at: now }).eq('so_id', id);
  if (error) throw new Error('Save failed: ' + error.message);
  return p;
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors });
  if (req.method !== 'POST') return json({ error: 'POST only' }, 405);
  const who = await caller(req);
  if (!who.ok) return json({ error: 'Not allowed' }, 403);
  const t0 = Date.now();
  let body: any = {}; try { body = await req.json(); } catch (_) { /* cron sends {} */ }
  const log = async (ok: boolean, x: Record<string, unknown>) => { await admin.from('ei_sync_log').insert({ ok, ms: Date.now() - t0, by_user: who.uid || null, kind: 'sales', ...x }); };
  try {
    if (!CODE || !PWD) throw new Error('EI_CODE / EI_PWD secrets are not set.');
    const jar = await signIn();
    if (body && body.profile) {
      const id = parseInt(String(body.profile), 10); if (!(id > 0)) return json({ error: 'bad SO' }, 400);
      return json({ ok: true, so_id: id, detail: await saveProfile(jar, id) });
    }
    const html = await eiGet(jar, 'sales_list.php'), rows = parseList(html);
    if (!rows.length) throw new Error('Signed in, but no sales orders were found in the Sales list page (layout changed?).');
    const known = new Map<number, { h: string; open: boolean; d: boolean }>();
    for (let from = 0; ; from += 1000) {
      const { data, error } = await admin.from('ei_sales').select('so_id,list_hash,is_open,detail_at').order('so_id').range(from, from + 999);
      if (error) throw new Error('Read failed: ' + error.message);
      (data || []).forEach((r: any) => known.set(+r.so_id, { h: r.list_hash || '', open: !!r.is_open, d: !!r.detail_at }));
      if (!data || data.length < 1000) break;
    }
    const ts = new Date().toISOString(), changed: number[] = [], up: any[] = [];
    for (const r of rows) {
      const h = await sha(JSON.stringify(r)), k = known.get(r.so_id);
      if (!k || k.h !== h || !k.open) { up.push({ ...r, list_hash: h, is_open: true, last_seen: ts, updated_at: ts }); if (k && k.h && k.h !== h) changed.push(r.so_id); }
    }
    for (let i = 0; i < up.length; i += 500) { const { error } = await admin.from('ei_sales').upsert(up.slice(i, i + 500), { onConflict: 'so_id' }); if (error) throw new Error('Save failed: ' + error.message); }
    // gone from the list: closed (never on a list that looks cut short)
    const ids = new Set(rows.map((r) => r.so_id)), openBefore = [...known.values()].filter((x) => x.open).length;
    const gone = [...known].filter(([id, x]) => x.open && !ids.has(id)).map(([id]) => id);
    if (gone.length && rows.length >= openBefore * 0.5) for (let i = 0; i < gone.length; i += 500) await admin.from('ei_sales').update({ is_open: false, updated_at: ts }).in('so_id', gone.slice(i, i + 500));
    // details: changed and new SOs first (newest first), then the older ones without details
    const newIds = up.filter((x) => !known.has(x.so_id)).map((x) => x.so_id);
    const need = [...new Set([...changed, ...newIds, ...rows.filter((r) => { const k = known.get(r.so_id); return k && !k.d; }).map((r) => r.so_id)])];
    let nd = 0; const bad: string[] = [];
    for (const id of need) {
      if (nd >= PROFILES_PER_RUN || Date.now() - t0 > BUDGET_MS) break;
      try { await saveProfile(jar, id); nd++; } catch (e) { bad.push(String((e as Error).message || e).slice(0, 120)); if (bad.length > 5) break; }
    }
    const left = need.length - nd;
    await log(!bad.length, { rows_read: rows.length, added: newIds.length, closed: gone.length, msg: `Sales orders: ${up.length} saved, ${nd} profiles read${left > 0 ? `, ${left} still to read` : ''}${bad.length ? ' · ' + bad.join(' · ') : ''}` });
    return json({ ok: true, rows: rows.length, saved: up.length, profiles: nd, left, ms: Date.now() - t0 });
  } catch (e) {
    const msg = String((e as Error)?.message || e).slice(0, 500);
    await log(false, { msg: 'Sales orders: ' + msg });
    return json({ ok: false, error: msg }, 200);
  }
});
