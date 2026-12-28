import { createClient } from 'npm:@supabase/supabase-js@2';

// ExpertOne → Expert Sales CRM: one login (Prabu's note, 28-12-2026).
//  - Only for a signed-in ExpertOne user who has a row in public.crm_login (set by the Admin; the user cannot change it).
//  - The CRM login email comes from that row, never from the browser.
//  - Signs "<ts>.<email>" with HMAC-SHA256 (key: secret CRM_SSO_SECRET, kept only here) and asks the CRM for a one-time link.
//  - The link is returned to the same user's new tab at once; it is not saved or logged.
//  - Nothing else in ExpertOne is read or changed, and no ExpertOne data goes to the CRM.
const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};
const json = (b: unknown, s = 200) => new Response(JSON.stringify(b), { status: s, headers: { ...cors, 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });
const CRM_SSO = 'https://fvwikgeneotyvoilohsr.supabase.co/functions/v1/crm-sso';
const CRM_HOME = 'https://crm.expertcustomerportal.in/';
const TRY_AGAIN = 'Could not open the CRM. Try again.';
const url = Deno.env.get('SUPABASE_URL')!;
const anon = Deno.env.get('SUPABASE_ANON_KEY')!;
const admin = createClient(url, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!);

export async function sign(secret: string, ts: number, email: string) {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const mac = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(`${ts}.${email}`));
  return [...new Uint8Array(mac)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors });
  if (req.method !== 'POST') return json({ ok: false, msg: 'POST only' }, 405);
  const auth = req.headers.get('authorization') || '';
  if (!/^Bearer\s+/i.test(auth)) return json({ ok: false, msg: 'Please sign in to ExpertOne first.' }, 401);
  const u = createClient(url, anon, { global: { headers: { Authorization: auth } } });
  const { data: user } = await u.auth.getUser();
  if (!user?.user) return json({ ok: false, msg: 'Please sign in to ExpertOne first.' }, 401);
  const { data: row } = await admin.from('crm_login').select('email, enabled').eq('user_id', user.user.id).maybeSingle();
  if (!row || !row.enabled) return json({ ok: false, msg: 'You do not have a CRM login. Please contact Prabu.' });
  const secret = Deno.env.get('CRM_SSO_SECRET') || '';
  if (!secret) return json({ ok: false, msg: 'The CRM link is not set up yet.' });
  const email = String(row.email).trim(), ts = Math.floor(Date.now() / 1000);
  let r: Response;
  try {
    r = await fetch(CRM_SSO, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-sso-sign': await sign(secret, ts, email) },
      body: JSON.stringify({ email, ts }),
      signal: AbortSignal.timeout(10000),
    });
  } catch (e) {
    console.log('crm-sso: no reply', String((e as Error)?.name || e));
    return json({ ok: false, msg: TRY_AGAIN });
  }
  const a: any = await r.json().catch(() => ({}));
  if (r.status === 200 && typeof a?.url === 'string' && a.url.startsWith(CRM_HOME)) return json({ ok: true, url: a.url });
  if (r.status === 403 && a?.code === 'admin') return json({ ok: false, signin: CRM_HOME, msg: 'Manager / Management logins sign in on the CRM itself.' });
  if (r.status === 403 && a?.code === 'off') return json({ ok: false, msg: 'Your CRM login is switched off. Please contact Prabu.' });
  if (r.status === 404 && a?.code === 'no_login') return json({ ok: false, msg: 'You do not have a CRM login. Please contact Prabu.' });
  console.log('crm-sso: status', r.status, a?.code || '');   // status only: never the link
  return json({ ok: false, msg: TRY_AGAIN });
});
