import { createClient } from 'npm:@supabase/supabase-js@2';

// Expert Internal → Expert One task copy (Santhosh, 22-12-2026).
//  - Signs in to expertinternal.in with the secrets EI_CODE / EI_PWD (set in Supabase → Edge Functions → Secrets, never in code or chat).
//  - Reads task_list.php (the whole list is in the page) and saves every row in public.ei_tasks (one row per task_id).
//  - A task that is no longer in the list is marked is_open = false (kept, not deleted).
//  - The list sync only reads Expert Internal. Task profile (22-12-2026): {profile}, {subcats}, {enqCheck} read one task's page;
//    {link}/{unlink} keep the user's own Expert Internal code + password (password in Supabase Vault only, after a test sign-in);
//    {assign} submits that page's Assign Task form from the user's OWN Expert Internal account (never the shared EI_CODE login).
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

async function signIn(code = CODE, pwd = PWD): Promise<Map<string, string>> {
  const jar = new Map<string, string>();
  const r1 = await fetch(BASE + 'index.php', { headers: { 'User-Agent': UA }, redirect: 'manual' });
  keepCookies(jar, r1); await r1.arrayBuffer();
  const body = new URLSearchParams({ code, pwd, login: '' });
  const r2 = await fetch(BASE + 'index.php', {
    method: 'POST', redirect: 'manual', body,
    headers: { 'User-Agent': UA, 'Content-Type': 'application/x-www-form-urlencoded', 'Cookie': cookieHeader(jar), 'Origin': BASE.slice(0, -1), 'Referer': BASE + 'index.php' },
  });
  keepCookies(jar, r2); await r2.arrayBuffer();
  return jar;
}
// Expert Internal account of one ExpertOne user: sign in and read the name in the top bar ("Admin 2 Prabu"); null = wrong code / password
async function eiWhoAmI(code: string, pwd: string): Promise<{ jar: Map<string, string>; name: string } | null> {
  const jar = await signIn(code, pwd);
  const r = await fetch(BASE + 'task_list.php', { headers: { 'User-Agent': UA, 'Cookie': cookieHeader(jar) }, redirect: 'manual' });
  const html = await r.text();
  if (r.status !== 200 || (/name=["']pwd["']/.test(html) && !/task_profile\.php/.test(html))) return null;
  const m = /<h6 class="px-3[^"]*"[^>]*>([\s\S]*?)<br/i.exec(html);
  return { jar, name: m ? m[1].replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim() : '' };
}
async function signInAndRead(): Promise<string> {
  const jar = await signIn();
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


// ---------- task profile (22-12-2026) ----------
const pick = (re: RegExp, s: string) => { const m = re.exec(s); return m ? m[1] : ''; };
function parseProfile(html: string) {
  const info: { k: string; v: string }[] = [];
  const left = pick(/<div class="leftcard[^"]*">([\s\S]*?)<!-- Center Content -->/i, html) || html;
  for (const blk of left.split(/<div class="col-sm-12[^"]*">/i).slice(1)) {
    const k = clean(pick(/<h6[^>]*>([\s\S]*?)<\/h6>/i, blk)); if (!k) continue;
    info.push({ k, v: clean(pick(/<h5[^>]*>([\s\S]*?)<\/h5>/i, blk)) });
  }
  const center = pick(/<!-- Center Content -->([\s\S]*?)<!-- Right Content -->/i, html);
  const flow = center.split(/<li[\s>]/i).slice(1).map((li) => {
    const sp = [...li.matchAll(/<span class="title">([\s\S]*?)<\/span>\s*<span class="subtitle">([\s\S]*?)<\/span>/gi)].map((m) => [clean(m[1]).replace(/[:\-]\s*$/, '').trim(), clean(m[2])]);
    const g = (k: string) => (sp.find((x) => x[0].toLowerCase() === k) || [])[1] || '';
    const who = sp.find((x) => !/^(created by|remark|prompt)$/i.test(x[0]));
    const prompts = [...li.matchAll(/class="pro"[^>]*data-name="([^"]*)"[^>]*data-rem="([^"]*)"/gi)].map((m) => ({ by: clean(m[1]), text: clean(m[2]) }));
    return {
      when: clean(pick(/<div class="date">([\s\S]*?)<\/div>/i, li)), status: clean(pick(/<div class="sts">([\s\S]*?)<\/div>/i, li)),
      sub: clean(pick(/<h6 class="title mt-2[^"]*">([\s\S]*?)<\/h6>/i, li)), open: /enqopen[\s\S]*?text-success/i.test(li),
      to: who ? who[0] : '', dept: who ? who[1] : '', by: g('created by'), remark: g('remark'), prompts,
    };
  });
  const form = pick(/<form id="myForm"[\s\S]*?>([\s\S]*?)<\/form>/i, html);
  const opts = (name: string) => { const sel = pick(new RegExp(`<select[^>]*name="${name}"[^>]*>([\\s\\S]*?)<\\/select>`, 'i'), form);
    return [...sel.matchAll(/<option([^>]*)>([\s\S]*?)<\/option>/gi)].filter((m) => !/disabled/i.test(m[1])).map((m) => { const v = /value="([^"]*)"/i.exec(m[1]); const t = clean(m[2]); return { v: v ? v[1] : t, t }; }); };
  return {
    info, flow, canAssign: !!form,
    enq_id: pick(/name="enq_id"[^>]*value="([^"]*)"/i, form), prior: pick(/name="prior"[^>]*value="([^"]*)"/i, form),
    cats: opts('task_cat').map((o) => o.t), people: opts('assign'),
  };
}
// Enquiry Flow of enquiry_profile.php (Santhosh 31-12-2026): one column per sub-enquiry (8878-A, -B, -C …) with its Budget,
// Quantity, Product, Remarks and steps; each step with its prompts, and the task id of the column's open step that has the
// Prompt box (form → ./submit.php: tk_id, enq_id, prompt_enq, prompt_insert). Only the open (newest) step has the box.
function parseSteps(c0: string) {
  return c0.split(/<div class="datetimests/i).slice(1).map((c) => {
    const sp = [...c.matchAll(/<span class="title">([\s\S]*?)<\/span>\s*<span class="subtitle">([\s\S]*?)<\/span>/gi)].map((m) => [clean(m[1]).replace(/[:\-]\s*$/, '').trim(), clean(m[2])]);
    const g = (k: string) => (sp.find((x) => x[0].toLowerCase() === k) || [])[1] || '';
    const who = sp.find((x) => !/^(created by|remark|prompt)$/i.test(x[0]));
    const prompts = c.split(/<div class="promptshow/i).slice(1).map((q) => {
      const t = [...q.matchAll(/<h6 class="title[^"]*">([\s\S]*?)<\/h6>/gi)].map((m) => clean(m[1]));
      return { by: t[0] || '', at: t[1] || '', text: clean(pick(/<h6 class="subtitle[^"]*">([\s\S]*?)<\/h6>/i, q)) };
    }).filter((x) => x.text);
    return {
      when: clean(pick(/<div class="date">([\s\S]*?)<\/div>/i, c)), status: clean(pick(/<div class="sts">([\s\S]*?)<\/div>/i, c)),
      sub: clean(pick(/<h6 class="title mt-2[^"]*">([\s\S]*?)<\/h6>/i, c)), to: who ? who[0] : '', dept: who ? who[1] : '',
      by: g('created by'), remark: g('remark'), prompts, tk: pick(/name="tk_id"[^>]*value="(\d+)"/i, c),
    };
  });
}
function parseEnqFlow(html: string) {
  const a = html.indexOf('id="flow"'), b = html.indexOf('id="quotsales"');
  const reg = html.slice(a < 0 ? 0 : a, b < 0 ? html.length : b);
  const cols = reg.split(/<div class="timelinecard\s/i).slice(1);
  const groups = (cols.length ? cols : [reg]).map((c) => {
    const hd = [...c.matchAll(/<span class="title fw-semibold">([\s\S]*?)<\/span>\s*<span class="subtitle">([\s\S]*?)<\/span>/gi)].map((m) => [clean(m[1]).replace(/:\s*$/, '').toLowerCase(), clean(m[2])]);
    const h = (k: string) => (hd.find((x) => x[0] === k) || [])[1] || '';
    const steps = parseSteps(c);
    return { no: clean(pick(/Enq No:\s*([^<]*)</i, c)), budget: h('budget'), qty: h('quantity'), product: h('product'), remarks: h('remarks'),
      steps, tk_id: (steps.find((x) => x.tk) || { tk: '' }).tk };
  });
  const steps = groups.flatMap((g) => g.steps);
  return { groups, steps, tk_id: (steps.find((x) => x.tk) || { tk: '' }).tk, enq_id: pick(/name="enq_id"[^>]*value="(\d+)"/i, reg),
    tks: steps.map((x) => x.tk).filter(Boolean) };
}
async function eiGet(jar: Map<string, string>, path: string) {
  const r = await fetch(BASE + path, { headers: { 'User-Agent': UA, 'Cookie': cookieHeader(jar) }, redirect: 'manual' });
  const html = await r.text();
  if (r.status >= 300 && r.status < 400) throw new Error(/task_profile/.test(path) ? 'This task is closed in Expert Internal (or the sign-in failed).' : 'Expert Internal sign-in failed.');
  return html;
}
async function eiAjax(jar: Map<string, string>, data: Record<string, string>) {
  const r = await fetch(BASE + 'ajax.php', { method: 'POST', body: new URLSearchParams(data), headers: { 'User-Agent': UA, 'Cookie': cookieHeader(jar), 'Content-Type': 'application/x-www-form-urlencoded', 'X-Requested-With': 'XMLHttpRequest' } });
  return await r.text();
}

// ---------- auth of the caller ----------
async function caller(req: Request): Promise<{ ok: boolean; uid?: string; name?: string; all?: boolean; names?: string[]; role?: string }> {
  const ck = req.headers.get('x-cron-key');
  if (ck) { const { data } = await admin.from('app_secrets').select('v').eq('k', 'mail_cron').maybeSingle(); return { ok: !!data?.v && data.v === ck }; }
  const auth = req.headers.get('authorization') || '';
  if (!/^Bearer\s+/i.test(auth)) return { ok: false };
  const u = createClient(url, anon, { global: { headers: { Authorization: auth } } });
  const { data: user } = await u.auth.getUser(); if (!user?.user) return { ok: false };
  const { data: role } = await u.rpc('my_role');
  const { data: me } = await admin.from('docs').select('data').eq('col', 'users').eq('id', user.user.id).maybeSingle();
  // managers (22-12-2026): only the Expert Internal names listed for them in ei_team (their own + their team's tasks)
  const { data: tm } = await admin.from('ei_team').select('ei_name').eq('user_id', user.user.id);
  const names = (tm || []).map((x: any) => String(x.ei_name).toLowerCase());
  // Admin, or '*' in ei_team (Bala, Sam) = all tasks; a Sub Admin role alone gives nothing (22-12-2026)
  const all = role === 'Admin' || names.includes('*');
  return { ok: all || names.length > 0, all, names, uid: user.user.id, name: String((me as any)?.data?.name || ''), role: String(role || '') };
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors });
  if (req.method !== 'POST') return json({ error: 'POST only' }, 405);
  const who = await caller(req);
  if (!who.ok) return json({ error: 'Not allowed' }, 403);
  const t0 = Date.now();
  const log = async (ok: boolean, x: Record<string, unknown>) => { await admin.from('ei_sync_log').insert({ ok, ms: Date.now() - t0, by_user: who.uid || null, ...x }); };
  let reqBody: any = {}; try { reqBody = await req.json(); } catch (_) { /* cron sends {} */ }
  // probe (cron key only, read-only): keeps one Expert Internal page's HTML in ei_debug so the task profile can be built to match it
  if (reqBody && reqBody.probe) {
    if (who.uid) return json({ error: 'Not allowed' }, 403);   // cron key only
    const jar = await signIn(), path = String(reqBody.probe).replace(/^\/+/, '');
    if (!/^[a-z_]+\.php(\?[\w=&%.-]*)?$/i.test(path)) return json({ error: 'bad page' }, 400);
    const r = await fetch(BASE + path, { headers: { 'User-Agent': UA, 'Cookie': cookieHeader(jar) }, redirect: 'manual' });
    const html = await r.text();
    await admin.from('ei_debug').insert({ path, status: r.status, html });
    return json({ ok: true, status: r.status, bytes: html.length });
  }
  // ---------- link this user's own Expert Internal account (22-12-2026) ----------
  if (reqBody && (reqBody.link || reqBody.unlink)) {
    if (!who.uid) return json({ error: 'Not allowed' }, 403);
    try {
      if (reqBody.unlink) { const { error } = await admin.rpc('ei_link_remove', { p_user: who.uid }); if (error) throw new Error(error.message); return json({ ok: true }); }
      const code = String(reqBody.link.code || '').trim(), pwd = String(reqBody.link.pwd || '');
      if (!code || !pwd) throw new Error('Type your Expert Internal code and password.');
      const me = await eiWhoAmI(code, pwd);
      if (!me) throw new Error('Expert Internal did not accept this code / password.');
      const { error } = await admin.rpc('ei_link_save', { p_user: who.uid, p_code: code, p_pwd: pwd, p_name: me.name || code });
      if (error) throw new Error('Could not save: ' + error.message);
      await log(true, { msg: `Linked Expert Internal account ${me.name || code} for ${who.name || who.uid}` });
      return json({ ok: true, name: me.name || code });
    } catch (e) { return json({ ok: false, error: String((e as Error)?.message || e).slice(0, 300) }, 200); }
  }
  // ---------- task profile actions (Admin / Sub Admin from the app; not the cron) ----------
  const tid = (v: unknown) => { const n = parseInt(String(v), 10); if (!(n > 0)) throw new Error('bad task'); return n; };
  if (reqBody && (reqBody.profile || reqBody.subcats || reqBody.enqCheck || reqBody.assign || reqBody.prompt)) {
    if (!who.uid) return json({ error: 'Not allowed' }, 403);
    // a manager opens / assigns / prompts only tasks of their own team: the task is with one of them, or one of them created
    // the enquiry (Santhosh 31-12-2026: Ragul's enquiry now with Malar Rohini – Divakar can still open it and prompt)
    const tk = reqBody.profile || (reqBody.assign && reqBody.assign.task_id) || (reqBody.prompt && reqBody.prompt.task_id);
    if (tk && !who.all) {
      const { data: row } = await admin.from('ei_tasks').select('task_for,created_by').eq('task_id', parseInt(String(tk), 10)).maybeSingle();
      const N = who.names || [], r0 = (row || {}) as any;
      if (!row || !(N.includes(String(r0.task_for || '').toLowerCase()) || N.includes(String(r0.created_by || '').toLowerCase()))) return json({ ok: false, error: 'This task is not in your team.' }, 200);
    }
    try {
      const jar = await signIn();
      if (reqBody.profile) {
        const id = tid(reqBody.profile), p = parseProfile(await eiGet(jar, 'task_profile.php?task_id=' + id));
        if (!p.info.length) throw new Error('Expert Internal sign-in failed, or the task page has changed.');
        let enq: unknown = null;
        if (p.enq_id) { try { enq = parseEnqFlow(await eiGet(jar, 'enquiry_profile.php?enq_id=' + encodeURIComponent(p.enq_id))); } catch (_) { enq = null; } }
        // the Prompt box: Admin, Sub Admin and Manager only (Santhosh 31-12-2026)
        const canPrompt = /^(Admin|Sub Admin|Manager)$/.test(who.role || '');
        return json({ ok: true, task_id: id, ...p, enq, canPrompt });
      }
      // ---------- Prompt on the enquiry (Santhosh 31-12-2026) ----------
      // sent from the user's OWN Expert Internal account, exactly as the paper-plane button of enquiry_profile.php sends it
      if (reqBody.prompt) {
        if (!/^(Admin|Sub Admin|Manager)$/.test(who.role || '')) throw new Error('Only Managers, Sub Admins and the Admin can send a prompt.');
        const id = tid(reqBody.prompt.task_id), text = String(reqBody.prompt.text || '').trim();
        if (!text) throw new Error('Type the prompt.'); if (text.length > 2000) throw new Error('Prompt is too long (2000 characters at most).');
        const p = parseProfile(await eiGet(jar, 'task_profile.php?task_id=' + id));
        if (!p.enq_id) throw new Error('This task is closed in Expert Internal, so no prompt can be added from here.');
        const { data: lk } = await admin.rpc('ei_link_pwd', { p_user: who.uid });
        const L = Array.isArray(lk) ? lk[0] : lk;
        if (!L || !L.pwd) throw new Error('Link your Expert Internal account first (Task List → Link my Expert Internal account).');
        const mine = await eiWhoAmI(L.ei_code, L.pwd);
        if (!mine) throw new Error('Your Expert Internal password has changed. Link your account again (Task List → Expert Internal account).');
        const path = 'enquiry_profile.php?enq_id=' + encodeURIComponent(p.enq_id);
        const f0 = parseEnqFlow(await eiGet(mine.jar, path));
        // the column chosen in the app (8878-A / -B / -C): its open step's Prompt box; else this task's own box, else the first
        const want = String(reqBody.prompt.tk || ''), tk = f0.tks.includes(want) ? want : f0.tks.includes(String(id)) ? String(id) : (want ? '' : f0.tk_id);
        if (!tk) throw new Error('Expert Internal does not show the Prompt box to your account for this enquiry.');
        const before = f0.steps.reduce((n, s) => n + s.prompts.length, 0);
        const r = await fetch(BASE + 'submit.php', { method: 'POST', redirect: 'manual', body: new URLSearchParams({ tk_id: tk, enq_id: f0.enq_id || p.enq_id, prompt_enq: text, prompt_insert: '' }),
          headers: { 'User-Agent': UA, 'Cookie': cookieHeader(mine.jar), 'Content-Type': 'application/x-www-form-urlencoded', 'Origin': BASE.slice(0, -1), 'Referer': BASE + path } });
        await r.arrayBuffer();
        const f1 = parseEnqFlow(await eiGet(mine.jar, path));
        const done = f1.steps.reduce((n, s) => n + s.prompts.length, 0) > before;
        await log(done, { msg: (done ? 'Prompt sent' : 'Prompt not confirmed') + ` on task ${id} (enquiry ${p.enq_id}) by ${who.name || who.uid} as ${mine.name || L.ei_code}` + (done ? '' : ` – HTTP ${r.status}`) });
        if (!done) throw new Error('Expert Internal did not confirm the prompt (HTTP ' + r.status + '). Check the enquiry in Expert Internal before trying again.');
        return json({ ok: true, enq: f1 });
      }
      if (reqBody.subcats) {
        const html = await eiAjax(jar, { sub_cat: String(reqBody.subcats) });
        const subs = [...html.matchAll(/<option([^>]*)>([\s\S]*?)<\/option>/gi)].filter((m) => !/disabled/i.test(m[1])).map((m) => { const v = /value="([^"]*)"/i.exec(m[1]); return v ? v[1] : clean(m[2]); }).filter(Boolean);
        return json({ ok: true, subs });
      }
      // Expert Internal answers JSON: exactly "alert" = the Sample Return must be updated first; any other answer = fine
      // (a plain /alert/ test also matched answers such as "no alert" and blocked every task – fixed 23-12-2026)
      if (reqBody.enqCheck) { const t = (await eiAjax(jar, { enq_check: String(reqBody.enqCheck) })).trim(); let v: unknown = t; try { v = JSON.parse(t); } catch (_) { /* plain text */ }
        return json({ ok: true, alert: String(v).trim().toLowerCase() === 'alert', answer: String(v).slice(0, 40) }); }
      const a = reqBody.assign || {}, id = tid(a.task_id);
      for (const k of ['task_cat', 'sub_cat', 'assign', 'remark']) if (!String(a[k] || '').trim()) throw new Error('Fill ' + k.replace('task_cat', 'Category').replace('sub_cat', 'SubCategory').replace('assign', 'Assign To').replace('remark', 'Remarks') + '.');
      // read the page again: the task must still be open and the form values come from it (task id, enquiry id, priority)
      // the change is made from the user's own Expert Internal account, so it shows there under their user ID
      const { data: lk } = await admin.rpc('ei_link_pwd', { p_user: who.uid });
      const L = Array.isArray(lk) ? lk[0] : lk;
      if (!L || !L.pwd) throw new Error('Link your Expert Internal account first (Task List → Expert Internal account).');
      const mine = await eiWhoAmI(L.ei_code, L.pwd);
      if (!mine) throw new Error('Your Expert Internal password has changed. Link your account again (Task List → Expert Internal account).');
      const ujar = mine.jar;
      const p = parseProfile(await eiGet(ujar, 'task_profile.php?task_id=' + id));
      if (!p.canAssign) throw new Error('This task cannot be assigned from your Expert Internal account (closed, or not yours to assign).');
      if (!p.cats.includes(String(a.task_cat))) throw new Error('Unknown category.');
      if (!p.people.some((x) => x.v === String(a.assign))) throw new Error('Unknown person in Assign To.');
      // multipart body built by hand, exactly as a browser sends this form (an empty file part when no file is attached)
      const B = '----ExpertOne' + crypto.randomUUID().replace(/-/g, ''), enc = new TextEncoder(), parts: Uint8Array[] = [];
      const field = (k: string, v: string) => parts.push(enc.encode(`--${B}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`));
      field('task_id', String(id)); field('enq_id', p.enq_id); field('task_cat', String(a.task_cat)); field('sub_cat', String(a.sub_cat));
      field('assign', String(a.assign)); field('prior', p.prior || '4');
      let bin = new Uint8Array(0), fname = '', ftype = 'application/octet-stream';
      if (a.file && a.file.b64) { bin = Uint8Array.from(atob(String(a.file.b64)), (c) => c.charCodeAt(0)); if (bin.length > 8 * 1024 * 1024) throw new Error('File over 8 MB.'); fname = String(a.file.name || 'file').replace(/["\r\n]/g, '_'); ftype = String(a.file.type || ftype); }
      parts.push(enc.encode(`--${B}\r\nContent-Disposition: form-data; name="file[]"; filename="${fname}"\r\nContent-Type: ${ftype}\r\n\r\n`), bin, enc.encode('\r\n'));
      field('remark', String(a.remark).trim()); field('ins_task1', '');
      parts.push(enc.encode(`--${B}--\r\n`));
      const total = parts.reduce((n, x) => n + x.length, 0), body = new Uint8Array(total); let o = 0; for (const x of parts) { body.set(x, o); o += x.length; }
      const r = await fetch(BASE + 'task_profile.php?task_id=' + id, { method: 'POST', body, redirect: 'manual', headers: { 'User-Agent': UA, 'Cookie': cookieHeader(ujar), 'Content-Type': 'multipart/form-data; boundary=' + B, 'Origin': BASE.slice(0, -1), 'Referer': BASE + 'task_profile.php?task_id=' + id } });
      const out = await r.text();
      let done = /Task Has Been Generated/i.test(out);
      // not sure from the answer: read the task again – it is closed now (Expert Internal makes a new task for the person), or its flow grew
      if (!done) { try { const p2 = parseProfile(await eiGet(ujar, 'task_profile.php?task_id=' + id)); done = p2.flow.length > p.flow.length || !p2.canAssign; } catch (_) { done = true; } }
      const person = (p.people.find((x) => x.v === String(a.assign)) || { t: a.assign }).t;
      await log(done, { msg: (done ? 'Assigned' : 'Assign not confirmed') + ` task ${id} (${a.task_cat} / ${a.sub_cat}) to ${person} by ${who.name || who.uid} as ${mine.name || L.ei_code}` + (done ? '' : ` – HTTP ${r.status}`) });
      if (!done) throw new Error('Expert Internal did not confirm the assignment (HTTP ' + r.status + '). Check the task in Expert Internal before trying again.');
      return json({ ok: true, to: person });
    } catch (e) { return json({ ok: false, error: String((e as Error)?.message || e).slice(0, 300) }, 200); }
  }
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
