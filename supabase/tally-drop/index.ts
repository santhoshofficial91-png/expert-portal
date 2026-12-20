// Edge function: tally-drop  (verify_jwt = false; protected by a key)
// 20-12-2026: called by ExpertOne_TallySend.tdl when someone presses Ctrl+K on the Day Book or a voucher register in
// TallyPrime ("HTTP Post", key in ?k=, Tally reads only XML with <HEADER><STATUS>1</STATUS>; ?r=xml).
// The key is checked against the TALLY_DROP_KEY secret or the SHA-256 kept in public.tally_drop_keys.
//   POST ?co=<Tally company or short name>&kind=vouchers&from=YYYYMMDD&to=YYYYMMDD   body: Tally XML (UTF-8/UTF-16, gzip allowed)
//   POST/GET ?co=..&kind=ping                                                    only "Tally can reach ExpertOne"
// The file goes to the private "tally-inbox" bucket and a row to public.tally_inbox (status pending);
// an Admin's ExpertOne tab with Auto import on imports it with the same code as "Import Tally XML (all vouchers)".
import { createClient } from "npm:@supabase/supabase-js@2";

const json = (b: unknown, status = 200) =>
  new Response(JSON.stringify(b), { status, headers: { "Content-Type": "application/json" } });

function safeEqual(a: string, b: string) {
  if (!a || a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}
async function sha256(s: string) {
  const h = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return [...new Uint8Array(h)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
// 20261215, 2026-12-15 or 15-Dec-2026 (Tally) -> 2026-12-15
function ymd(v: string | null): string | null {
  const s = String(v ?? "").trim();
  if (/^\d{8}$/.test(s)) return `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}`;
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
  const m = s.match(/^(\d{1,2})[- ]([A-Za-z]{3})[a-z]*[- ,]+(\d{2,4})$/);
  if (!m) return null;
  const mon = "jan feb mar apr may jun jul aug sep oct nov dec".split(" ").indexOf(m[2].toLowerCase());
  if (mon < 0) return null;
  const y = m[3].length === 2 ? 2000 + Number(m[3]) : Number(m[3]);
  return `${y}-${String(mon + 1).padStart(2, "0")}-${m[1].padStart(2, "0")}`;
}
const int = (s: string | null) => (s && /^\d{1,15}$/.test(s) ? Number(s) : null);
const MAX = 50 * 1024 * 1024;

Deno.serve(async (req) => {
  const u = new URL(req.url);
  // TallyPrime's HTTP Post reads only XML: <HEADER><STATUS>1</STATUS></HEADER> = stored
  const asXml = u.searchParams.get("r") === "xml";
  const reply = (b: Record<string, unknown>, status = 200) => {
    if (!asXml) return json(b, status);
    const esc = (t: unknown) => String(t ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
    const ok = status === 200 ? 1 : 0;
    const x = `<ENVELOPE><HEADER><VERSION>1</VERSION><STATUS>${ok}</STATUS></HEADER><BODY><DATA><ID>${esc(b.id)}</ID><ERROR>${esc(b.error)}</ERROR></DATA></BODY></ENVELOPE>`;
    return new Response(x, { status: 200, headers: { "Content-Type": "text/xml" } });
  };
  if (req.method !== "POST" && !(req.method === "GET" && u.searchParams.get("kind") === "ping")) return reply({ error: "POST only" }, 405);

  const sb = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
  const sentKey = req.headers.get("x-drop-key") ?? u.searchParams.get("k") ?? "";
  let authed = safeEqual(Deno.env.get("TALLY_DROP_KEY") ?? "", sentKey);
  if (!authed && sentKey.length >= 20 && sentKey.length <= 200) {
    const { data } = await sb.from("tally_drop_keys").select("id").eq("key_sha256", await sha256(sentKey)).eq("enabled", true).limit(1);
    authed = !!(data && data.length);
  }
  if (!authed) {
    console.log(JSON.stringify({ event: "tally_drop_auth_failed" }));
    return reply({ error: "unauthorized" }, 401);
  }
  let company = (u.searchParams.get("company") ?? u.searchParams.get("co") ?? "").trim().slice(0, 200);
  const kind = u.searchParams.get("kind") ?? "";
  if (!company) return reply({ error: "company missing" }, 400);
  if (!["ping", "vouchers", "masters"].includes(kind)) return reply({ error: "kind must be ping, vouchers or masters" }, 400);
  const allowed = (Deno.env.get("TALLY_COMPANIES") ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  if (allowed.length) {
    // the TDL sends a short name (co=Expert / co=Branditude): it is the allowed Tally company whose name contains it
    const lc = company.toLowerCase();
    const hit = allowed.find((a) => a === company) ?? allowed.find((a) => lc.length >= 4 && a.toLowerCase().includes(lc));
    if (!hit) return reply({ error: "company not allowed" }, 403);
    company = hit;
  }

  const state: Record<string, unknown> = { company, last_seen: new Date().toISOString(), agent: (req.headers.get("x-agent") ?? "").slice(0, 60) || "TallyPrime Ctrl+K" };
  const note = u.searchParams.get("note");
  if (note != null) state.note = note.slice(0, 300);

  if (kind === "ping") {
    const { error } = await sb.from("tally_sync_state").upsert(state, { onConflict: "company" });
    if (error) return reply({ error: error.message }, 500);
    return reply({ ok: true });
  }

  const fromD = ymd(u.searchParams.get("from")), toD = ymd(u.searchParams.get("to"));
  const altNow = int(u.searchParams.get("alter"));

  // body: raw Tally XML bytes (UTF-8 or UTF-16, kept as they are), optionally gzip
  let buf = new Uint8Array(await req.arrayBuffer());
  if (/gzip/i.test(req.headers.get("content-encoding") ?? "") || (buf[0] === 0x1f && buf[1] === 0x8b)) {
    try {
      buf = new Uint8Array(await new Response(new Blob([buf]).stream().pipeThrough(new DecompressionStream("gzip"))).arrayBuffer());
    } catch {
      return reply({ error: "could not unzip the body" }, 400);
    }
  }
  if (buf.length < 20) return reply({ error: "empty body" }, 400);
  if (buf.length > MAX) return reply({ error: "file larger than 50 MB" }, 413);
  // count the vouchers (Tally Day Book XML is UTF-16 or UTF-8)
  const u16 = buf.length > 1 && ((buf[0] === 0xff && buf[1] === 0xfe) || buf[1] === 0);
  const text = (u16 ? new TextDecoder("utf-16le") : new TextDecoder()).decode(buf);
  const nVch = (text.match(/<VOUCHER[\s>]/g) || []).length;
  if (kind === "vouchers" && nVch === 0) {
    state.note = "Sent, but there was no voucher in it (wrong period, or a TDL hides vouchers from export)";
    await sb.from("tally_sync_state").upsert(state, { onConflict: "company" });
    console.log(JSON.stringify({ event: "tally_drop_no_vouchers", bytes: buf.length }));
    return reply({ error: "no voucher in the data sent" }, 422);
  }

  const slug = company.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "company";
  const now = new Date();
  const path = `${slug}/${now.toISOString().slice(0, 10)}/${now.getTime()}-${kind}.xml`;
  const up = await sb.storage.from("tally-inbox").upload(path, buf, { contentType: "text/xml", upsert: false });
  if (up.error) return reply({ error: "storage: " + up.error.message }, 500);

  const row = { company, kind, path, bytes: buf.length, from_date: fromD, to_date: toD, alter_id: altNow };
  const ins = await sb.from("tally_inbox").insert(row).select("id").single();
  if (ins.error) {
    await sb.storage.from("tally-inbox").remove([path]);
    return reply({ error: ins.error.message }, 500);
  }
  state.note = `Sent ${nVch} voucher(s)` + (fromD ? ` · ${fromD}${toD && toD !== fromD ? " to " + toD : ""}` : "");
  await sb.from("tally_sync_state").upsert(state, { onConflict: "company" });
  console.log(JSON.stringify({ event: "tally_drop_stored", kind, bytes: buf.length, vouchers: nVch, id: ins.data.id }));
  return reply({ ok: true, id: ins.data.id, bytes: buf.length });
});
