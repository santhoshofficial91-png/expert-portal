import { createClient } from 'npm:@supabase/supabase-js@2';

// Courier tracking for Delivery Requests (mode Courier + docket number) through TrackingMore (API v4).
//  - Delivery team / Admin: POST {ids:[...], force?} → tracks those requests now.
//  - Cron (x-cron-key = app_secrets 'mail_cron'): tracks every open courier request not checked in the last 30 minutes (job every 30 minutes).
//  - Cron + {test:{no, courier}}: tracks one number without saving anything (setup check).
// The result is saved on the request (trk) and the app status moves forward by itself:
//   courier "in transit" → In Transit, "out for delivery" → Out for Delivery, "delivered" → Delivered (shown in yellow).
//   The delivery team then presses Completed, which moves the request to the Delivered page (closed = true).
const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type, x-cron-key',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};
const json = (b: unknown, s = 200) => new Response(JSON.stringify(b), { status: s, headers: { ...cors, 'Content-Type': 'application/json' } });
const KEY = (Deno.env.get('TRACKINGMORE_API_KEY') || '').trim();
const API = 'https://api.trackingmore.com/v4';
const DLV_TEAM = ['74d4815e-c232-48cd-9cea-dfaa56a21e48', 'db4498a1-51a1-460a-b24a-e58cfc0aa615'];
const url = Deno.env.get('SUPABASE_URL')!;
const admin = createClient(url, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!);
const getDoc = async (col: string, id: string) => (await admin.from('docs').select('data').eq('col', col).eq('id', id).maybeSingle()).data?.data ?? null;
const nowISO = () => new Date().toISOString();

// courier name typed by the delivery team → TrackingMore courier code (a hint; the number is also auto-detected)
const HINTS: [RegExp, string][] = [
  [/\bst\b|s\.t\.|st\s*courier/i, 'st-courier'], [/dtdc/i, 'dtdc'], [/profession/i, 'professional-couriers'], [/blue\s*dart/i, 'bluedart'],
  [/delhivery/i, 'delhivery'], [/trackon/i, 'trackon'], [/xpress\s*bees/i, 'xpressbees'], [/ecom/i, 'ecom-express'],
  [/speed\s*post|india\s*post/i, 'india-post'], [/tirupati/i, 'shree-tirupati'], [/maruti/i, 'shree-maruti'], [/gati/i, 'gati-kwe'],
  [/shadow\s*fax/i, 'shadowfax'], [/ekart/i, 'ekart'], [/fedex/i, 'fedex'], [/dhl/i, 'dhl'], [/franch/i, 'franch-express'],
];
const hintOf = (name: string) => HINTS.find(([re]) => re.test(name || ''))?.[1] || '';
const tm = async (path: string, init: RequestInit = {}) => {
  const r = await fetch(API + path, { ...init, headers: { 'Content-Type': 'application/json', 'Tracking-Api-Key': KEY, ...(init.headers || {}) } });
  const j = await r.json().catch(() => ({}));
  return { http: r.status, code: j?.meta?.code, msg: j?.meta?.message || '', data: j?.data };
};
async function courierCode(no: string, name: string, known: string) {
  if (known) return known;
  const hint = hintOf(name);
  const d = await tm('/couriers/detect', { method: 'POST', body: JSON.stringify({ tracking_number: no }) });
  const list: string[] = Array.isArray(d.data) ? d.data.map((c: any) => c.courier_code).filter(Boolean) : [];
  if (hint && list.includes(hint)) return hint;
  const w = String(name || '').toLowerCase().replace(/courier[s]?|express|logistics|pvt|ltd|\./g, ' ').trim().split(/\s+/)
    .filter((x) => x.length > 2 && !/^(speed|parcel|parcels|service|services|cargo|transport|transports|carriers?|movers|packers|india|global|roadways|lines|agency|the|and)$/.test(x));
  const byName = list.find((c) => w.some((x) => c.includes(x)));
  // never guess: a number like 31072 also exists at DHL etc. (06-12-2026: a local transporter's LR got a DHL sea shipment from April).
  // Track only when the courier name points to a courier TrackingMore knows.
  return byName || hint || '';
}
const TXT: Record<string, string> = { pending: 'Waiting for the courier update', notfound: 'Not found yet at the courier', inforeceived: 'Booked with the courier', transit: 'In transit', pickup: 'Out for delivery', delivered: 'Delivered (courier)', undelivered: 'Delivery attempt failed', exception: 'Problem with the shipment', expired: 'Tracking expired' };
function shape(t: any, code: string) {
  const ev = ((t?.origin_info?.trackinfo || []) as any[]).concat((t?.destination_info?.trackinfo || []) as any[])
    .map((e) => ({ at: String(e.checkpoint_date || e.Date || ''), what: String(e.tracking_detail || e.StatusDescription || e.Details || ''), loc: String(e.location || e.Details || ''), st: String(e.checkpoint_delivery_status || '') }))
    .filter((e) => e.what || e.at)
    // domestic shipments come in both origin_info and destination_info: keep each scan once
    .filter((e, i, A) => A.findIndex((x) => x.at === e.at && x.what === e.what) === i)
    .sort((a, b) => b.at.localeCompare(a.at));
  const st = String(t?.delivery_status || 'pending').toLowerCase();
  const last = ev[0];
  return { code, st, txt: TXT[st] || st, sub: String(t?.substatus || ''), last: String(t?.latest_event || last?.what || ''), loc: last?.loc || '', time: String(t?.latest_checkpoint_time || last?.at || ''), ev: ev.slice(0, 12), at: nowISO() };
}
async function trackOne(no: string, name: string, known: string) {
  if (!KEY) return { err: 'TRACKINGMORE_API_KEY is not set in Supabase' };
  const code = await courierCode(no, name, known);
  if (!code) return { err: 'Courier not recognised for this number. Check the courier name and the number.' };
  const c = await tm('/trackings/create', { method: 'POST', body: JSON.stringify({ tracking_number: no, courier_code: code }) });
  if (c.http === 401 || c.code === 401) return { err: 'TrackingMore refused the API key' };
  let t = c.code === 200 && c.data && !Array.isArray(c.data) ? c.data : null;
  if (!t || !(t.origin_info?.trackinfo || []).length) {
    const g = await tm(`/trackings/get?tracking_numbers=${encodeURIComponent(no)}&courier_code=${encodeURIComponent(code)}`);
    const x = Array.isArray(g.data) ? g.data[0] : g.data;
    if (x) t = x;
    else if (!t) return { err: `TrackingMore: ${c.msg || g.msg || 'no result'}`, code };
  }
  return { trk: shape(t, code) };
}
const RANK: Record<string, number> = { 'Pending': 0, 'In Transit': 1, 'Out for Delivery': 2, 'Delivered': 3 };
const appSt = (s: string) => s === 'delivered' ? 'Delivered' : s === 'transit' || s === 'undelivered' || s === 'inforeceived' ? 'In Transit' : s === 'pickup' ? 'Out for Delivery' : '';

async function trackDoc(id: string, force: boolean) {
  const d = await getDoc('dlv', id);
  if (!d) return { id, err: 'not found' };
  if (d.mode !== 'Courier' || !String(d.docket || '').trim()) return { id, err: 'No courier number' };
  if ((d.closed === true || ['Cancelled', 'Returned'].includes(d.status) || (d.status === 'Delivered' && d.trk?.st === 'delivered')) && !force) return { id, skip: 'closed' };
  const no = String(d.docket).replace(/\s+/g, '');
  const sameNo = d.trk && d.trk.no === no;
  if (!force && sameNo && d.trk.at && Date.now() - Date.parse(d.trk.at) < 25 * 60e3) return { id, skip: 'recent', trk: d.trk };
  const r: any = await trackOne(no, String(d.cName || ''), sameNo ? String(d.trk.code || '') : '');
  const cur = (await getDoc('dlv', id)) || d;
  if (r.err) { await admin.from('docs').update({ data: { ...cur, trk: { ...(sameNo ? cur.trk : {}), no, err: r.err, at: nowISO() } } }).eq('col', 'dlv').eq('id', id); return { id, err: r.err }; }
  // the newest scan must not be older than this dispatch (7 days margin): otherwise it is somebody else's shipment with the same number
  const sent = String(d.dock?.date || d.date || '').slice(0, 10), newest = (r.trk.ev || []).map((e: any) => Date.parse(e.at)).filter((x: number) => x > 0).sort((a: number, b: number) => b - a)[0];
  if (sent && newest && newest < Date.parse(sent) - 7 * 864e5) {
    const err = `This number belongs to another shipment (${r.trk.code}, last scan ${String(r.trk.time || '').slice(0, 10)}, before this dispatch). Not tracked.`;
    await admin.from('docs').update({ data: { ...cur, trk: { no, err, at: nowISO() } } }).eq('col', 'dlv').eq('id', id); return { id, err };
  }
  const trk = { ...r.trk, no };
  const nd: any = { ...cur, trk };
  const want = appSt(trk.st);
  if (want && cur.status in RANK && RANK[want] > RANK[cur.status]) {
    nd.status = want; nd.dispAt = cur.dispAt || nowISO();
    if (want === 'Delivered') { nd.closed = false; nd.deliveredAt = trk.time || nowISO(); nd.delBy = 'courier'; }
    nd.log = [...(cur.log || []), { at: nowISO(), by: '', what: `Status: ${want} (courier tracking)` }];
    if (cur.by) await admin.from('docs').insert({ col: 'chats', id: 'c' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7), data: { from: DLV_TEAM[0], to: cur.by, text: `🚚 ${cur.no} (${cur.party}) is now ${want} (courier tracking).\nCourier: ${cur.cName || ''} · ${no}${trk.last ? '\n' + trk.last : ''}`, at: nowISO() } });
  }
  await admin.from('docs').update({ data: nd }).eq('col', 'dlv').eq('id', id);
  return { id, trk, status: nd.status, closed: nd.closed, deliveredAt: nd.deliveredAt };
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors });
  try {
    const body = await req.json().catch(() => ({}));
    const ck = req.headers.get('x-cron-key');
    if (ck) {
      const { data: s } = await admin.from('app_secrets').select('v').eq('k', 'mail_cron').maybeSingle();
      if (!s || s.v !== ck) return json({ error: 'Bad key' }, 401);
      if (body.test) return json({ keySet: !!KEY, ...(await trackOne(String(body.test.no || ''), String(body.test.courier || ''), '')) });
      const { data: rows } = await admin.from('docs').select('id, data').eq('col', 'dlv').eq('data->>mode', 'Courier');
      const open = (rows || []).filter((r: any) => r.data?.docket && r.data?.closed !== true && !['Delivered', 'Cancelled', 'Returned'].includes(r.data?.status));
      const out = []; for (const r of open.slice(0, 60)) out.push(await trackDoc(r.id, false));
      return json({ checked: out.length, out });
    }
    const caller = createClient(url, Deno.env.get('SUPABASE_ANON_KEY')!, { global: { headers: { Authorization: req.headers.get('Authorization') ?? '' } } });
    const { data: { user } } = await caller.auth.getUser();
    if (!user) return json({ error: 'Not signed in' }, 401);
    const me = await getDoc('users', user.id);
    if (!me || me.active === false) return json({ error: 'Not allowed' }, 403);
    if (!(me.role === 'Admin' || me.role === 'Sub Admin' || DLV_TEAM.includes(user.id))) return json({ error: 'Only the delivery team can track couriers' }, 403);
    const ids = (Array.isArray(body.ids) ? body.ids : []).map(String).slice(0, 40);
    const out = []; for (const id of ids) out.push(await trackDoc(id, !!body.force));
    return json({ out });
  } catch (e) {
    return json({ error: String((e as Error).message || e) }, 500);
  }
});
