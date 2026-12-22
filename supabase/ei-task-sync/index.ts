import { createClient } from 'npm:@supabase/supabase-js@2';

// Expert Internal → Expert One task copy (Santhosh, 22-12-2026).
//  - Signs in to expertinternal.in with the secrets EI_CODE / EI_PWD (set in Supabase → Edge Functions → Secrets, never in code or chat).
//  - Reads task_list.php (the whole list is in the page) and saves every row in public.ei_tasks (one row per task_id).
//  - A task that is no longer in the list is marked is_open = false (kept, not deleted).
//  - Only reads Expert Internal: nothing is submitted there apart from the sign-in form.
//  - Cron (x-cron-key = app_secrets 'mail_cron'): every 15 minutes. Admin / Sub Admin: POST from the Task List page ("Sync now").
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
const UA = 'Mozilla/5.0 (ExpertOne task sync)';

// ---------- cookies ----------
function keepCookies(jar: Map<string, string>, res: Response) {
  const list = (res.headers as any).getSetCookie ? (res.headers as any).getSetCookie() as string[] : [res.headers.get('set-cookie') || ''];
  for (const c of list) { const m = /^\s*([^=;\s]+)=([^;]*)/.exec(c || ''); if (m) jar.set(m[1], m[2]); }
}
const cookieHeader = (jar: Map<string, string>) => [...jar].map(([k, v]) => `${k}=${v}`).join('; ');

async function signInAndRead(): Promise<string> {
  const jar = new Map<string, string>();
  const r1 = await fetch(BASE + 'index.php', { headers: { 'User-Agent': UA }, redirect: 'manual' });
  keepCookies(jar, r1); await r1.arrayBuffer();
  const body = new URLSearchParams({ code: CODE, pwd: PWD, login: '' });
  const r2 = await fetch(BASE + 'index.php', {
    method: 'POST', redirect: 'manual', body,
    headers: { 'User-Agent': UA, 'Content-Type': 'application/x-www-form-urlencoded', 'Cookie': cookieHeader(jar), 'Origin': BASE.slice(0, -1), 'Referer': BASE + 'index.php' },
  });
  keepCookies(jar, r2); await r2.arrayBuffer();
  const r3 = await fetch(BASE + 'task_list.php', { headers: { 'User-Agent': UA, 'Cookie': cookieHeader(jar) }, redirect: 'manual' });
  keepCookies(jar, r3);
  const html = await r3.text();
  if (r3.status >= 300 && r3.status < 400) throw new Error('Expert Internal sign-in failed (sent back to the login page). Check EI_CODE / EI_PWD.');
  if (r3.status !== 200) throw new Error('Expert Internal answered HTTP ' + r3.status);
  if (!/task_profile\.php\?task_id=/.test(html) && /name=["']pwd["']/.test(html)) throw new Error('Expert Internal sign-in failed (login page shown). Check EI_CODE / EI_PWD.');
  return html;
}

// ---------- parsing ----------
const ENT: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', '#39': "'" };
const clean = (s: string) => s.replace(/<[^>]*>/g, ' ')
  .replace(/&(#x[0-9a-f]+|#\d+|[a-z0-9]+);/gi, (m, e) => e[0] === '#' ? String.fromCodePoint(e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10)) : (ENT[e.toLowerCase()] ?? m))
  .replace(/\s+/g, ' ').trim();
const num = (s: string) => { const n = parseFloat(String(s || '').replace(/,/g, '')); return Number.isFinite(n) ? n : null; };
function dmy(s: string) { const m = /(\d{1,2})-(\d{1,2})-(\d{4})\s*$/.exec(s || ''); return m ? `${m[3]}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}` : null; }
// "3 mins ago", "1 hr 7 mins ago", "2 days ago", "1 week ago", "just now" → time of the last change (approximate)
function agoToTime(s: string, now: number) {
  const t = (s || '').toLowerCase(); if (!t) return null;
  // Expert Internal shows just "ago" for a change made a moment ago
  if (!/\d/.test(t)) return /ago|now|sec/.test(t) ? new Date(now).toISOString() : null;
  const U: [RegExp, number][] = [[/(\d+)\s*(?:sec|second)/, 1e3], [/(\d+)\s*(?:min|minute)/, 6e4], [/(\d+)\s*(?:hr|hour)/, 36e5], [/(\d+)\s*day/, 864e5], [/(\d+)\s*(?:week|wk)/, 6048e5], [/(\d+)\s*(?:month|mon\b)/, 2592e6], [/(\d+)\s*(?:year|yr)/, 31536e6]];
  let ms = 0, hit = false;
  for (const [re, k] of U) { const m = re.exec(t); if (m) { ms += +m[1] * k; hit = true; } }
  return hit ? new Date(now - ms).toISOString() : null;
}
type Row = Record<string, unknown>;
function parse(html: string, now: number): Row[] {
  const tb = /<tbody[^>]*>([\s\S]*?)<\/tbody>/i.exec(html);
  const src = tb ? tb[1] : html;
  const out: Row[] = [], seen = new Set<number>();
  for (const tr of src.split(/<tr[\s>]/i).slice(1)) {
    const idm = /task_profile\.php\?task_id=(\d+)/.exec(tr); if (!idm) continue;
    const id = +idm[1]; if (seen.has(id)) continue; seen.add(id);
    const td = [...tr.matchAll(/<td[^>]*>([\s\S]*?)<\/td>/gi)].map((m) => clean(m[1]));
    if (td.length < 9) continue;
    const [, enq, company, product, bqv, created, taskFor, stat, timer] = td;
    const b = bqv.split(/\s+-\s+/), cr = created.split(/\s+-\s+/), st = stat.split(/\s+-\s+/);
    out.push({
      task_id: id, enq_no: enq || null, company: company || null, product: product || null,
      budget: num(b[0]), qty: num(b[1]), value_lakh: num(b[2]), bqv_text: bqv || null,
      created_by: cr.length > 1 ? cr.slice(0, -1).join(' - ') : created || null, created_on: dmy(created),
      task_for: taskFor || null, status: st[0] || null, sub_status: st.slice(1).join(' - ') || null,
      timer_text: timer || null, last_change: agoToTime(timer, now),
    });
  }
  return out;
}

// ---------- auth of the caller ----------
async function caller(req: Request): Promise<{ ok: boolean; uid?: string }> {
  const ck = req.headers.get('x-cron-key');
  if (ck) { const { data } = await admin.from('app_secrets').select('v').eq('k', 'mail_cron').maybeSingle(); return { ok: !!data?.v && data.v === ck }; }
  const auth = req.headers.get('authorization') || '';
  if (!/^Bearer\s+/i.test(auth)) return { ok: false };
  const u = createClient(url, anon, { global: { headers: { Authorization: auth } } });
  const { data: user } = await u.auth.getUser(); if (!user?.user) return { ok: false };
  const { data: role } = await u.rpc('my_role');
  return { ok: role === 'Admin' || role === 'Sub Admin', uid: user.user.id };
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors });
  if (req.method !== 'POST') return json({ error: 'POST only' }, 405);
  const who = await caller(req);
  if (!who.ok) return json({ error: 'Not allowed' }, 403);
  const t0 = Date.now();
  const log = async (ok: boolean, x: Record<string, unknown>) => { await admin.from('ei_sync_log').insert({ ok, ms: Date.now() - t0, by_user: who.uid || null, ...x }); };
  try {
    if (!CODE || !PWD) throw new Error('EI_CODE / EI_PWD secrets are not set yet (Supabase → Edge Functions → Secrets).');
    const now = Date.now(), html = await signInAndRead(), rows = parse(html, now);
    if (!rows.length) throw new Error('Signed in, but no tasks were found in the task list page (layout changed?).');
    const ts = new Date(now).toISOString();
    // read every saved task in pages (the API returns at most 1000 rows per call)
    const known = new Map<number, boolean>();
    for (let from = 0; ; from += 1000) {
      const { data, error } = await admin.from('ei_tasks').select('task_id,is_open').order('task_id').range(from, from + 999);
      if (error) throw new Error('Read failed: ' + error.message);
      (data || []).forEach((r: any) => known.set(+r.task_id, !!r.is_open));
      if (!data || data.length < 1000) break;
    }
    const added = rows.filter((r) => !known.has(r.task_id as number)).length;
    for (let i = 0; i < rows.length; i += 500) {
      const part = rows.slice(i, i + 500).map((r) => ({ ...r, is_open: true, last_seen: ts, closed_seen: null }));
      const { error } = await admin.from('ei_tasks').upsert(part, { onConflict: 'task_id' });
      if (error) throw new Error('Save failed: ' + error.message);
    }
    // close the ones that left the list, but never on a list that looks cut short
    const openBefore = [...known.values()].filter(Boolean).length, now_ids = new Set(rows.map((r) => r.task_id as number));
    const gone = [...known].filter(([id, op]) => op && !now_ids.has(id)).map(([id]) => id);
    let closed = 0;
    if (gone.length && rows.length >= openBefore * 0.5) {
      for (let i = 0; i < gone.length; i += 500) {
        const { error } = await admin.from('ei_tasks').update({ is_open: false, closed_seen: ts }).in('task_id', gone.slice(i, i + 500));
        if (error) throw new Error('Close update failed: ' + error.message);
      }
      closed = gone.length;
    }
    await log(true, { rows_read: rows.length, added, closed, msg: null });
    return json({ ok: true, rows: rows.length, added, closed, ms: Date.now() - t0 });
  } catch (e) {
    const msg = String((e as Error)?.message || e).slice(0, 500);
    await log(false, { msg });
    return json({ ok: false, error: msg }, 200);
  }
});
