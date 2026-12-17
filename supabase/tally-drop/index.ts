// Edge function: tally-drop  (verify_jwt = false; protected by the TALLY_DROP_KEY secret in the x-drop-key header)
// Called by ExpertOne-TallySync.ps1 on the Tally cloud PC every 30 minutes.
//   POST ?company=<Tally company>&kind=ping                    -> only "the script is alive" (+ alt ids)
//   POST ?company=..&kind=vouchers|masters&from=YYYYMMDD&to=YYYYMMDD&alter=N   body: Tally XML (gzip allowed)
// The file goes to the private "tally-inbox" bucket and a row to public.tally_inbox (status pending);
// an Admin's ExpertOne tab with Auto import on imports it.
import { createClient } from "npm:@supabase/supabase-js@2";

const json = (b: unknown, status = 200) =>
  new Response(JSON.stringify(b), { status, headers: { "Content-Type": "application/json" } });

function safeEqual(a: string, b: string) {
  if (!a || a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}
const ymd = (s: string | null) => (s && /^\d{8}$/.test(s) ? `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}` : null);
const int = (s: string | null) => (s && /^\d{1,15}$/.test(s) ? Number(s) : null);
const MAX = 50 * 1024 * 1024;

Deno.serve(async (req) => {
  if (req.method !== "POST") return json({ error: "POST only" }, 405);
  if (!safeEqual(Deno.env.get("TALLY_DROP_KEY") ?? "", req.headers.get("x-drop-key") ?? "")) {
    console.log(JSON.stringify({ event: "tally_drop_auth_failed" }));
    return json({ error: "unauthorized" }, 401);
  }
  const u = new URL(req.url);
  const company = (u.searchParams.get("company") ?? "").trim().slice(0, 200);
  const kind = u.searchParams.get("kind") ?? "";
  if (!company) return json({ error: "company missing" }, 400);
  if (!["ping", "vouchers", "masters"].includes(kind)) return json({ error: "kind must be ping, vouchers or masters" }, 400);
  const allowed = (Deno.env.get("TALLY_COMPANIES") ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  if (allowed.length && !allowed.includes(company)) return json({ error: "company not allowed" }, 403);

  const sb = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
  const state: Record<string, unknown> = { company, last_seen: new Date().toISOString(), agent: (req.headers.get("x-agent") ?? "").slice(0, 60) || null };
  const av = int(u.searchParams.get("alt_vch")), am = int(u.searchParams.get("alt_mst"));
  if (av != null) state.alt_vch_id = av;
  if (am != null) state.alt_mst_id = am;
  const note = u.searchParams.get("note");
  if (note != null) state.note = note.slice(0, 300);

  if (kind === "ping") {
    const { error } = await sb.from("tally_sync_state").upsert(state, { onConflict: "company" });
    if (error) return json({ error: error.message }, 500);
    return json({ ok: true });
  }

  // body: raw Tally XML bytes (UTF-8 or UTF-16, kept as they are), optionally gzip
  let buf = new Uint8Array(await req.arrayBuffer());
  if (/gzip/i.test(req.headers.get("content-encoding") ?? "") || (buf[0] === 0x1f && buf[1] === 0x8b)) {
    try {
      buf = new Uint8Array(await new Response(new Blob([buf]).stream().pipeThrough(new DecompressionStream("gzip"))).arrayBuffer());
    } catch {
      return json({ error: "could not unzip the body" }, 400);
    }
  }
  if (buf.length < 20) return json({ error: "empty body" }, 400);
  if (buf.length > MAX) return json({ error: "file larger than 50 MB" }, 413);

  const slug = company.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "company";
  const now = new Date();
  const path = `${slug}/${now.toISOString().slice(0, 10)}/${now.getTime()}-${kind}.xml`;
  const up = await sb.storage.from("tally-inbox").upload(path, buf, { contentType: "text/xml", upsert: false });
  if (up.error) return json({ error: "storage: " + up.error.message }, 500);

  const row = {
    company, kind, path, bytes: buf.length,
    from_date: ymd(u.searchParams.get("from")), to_date: ymd(u.searchParams.get("to")),
    alter_id: int(u.searchParams.get("alter")),
  };
  const ins = await sb.from("tally_inbox").insert(row).select("id").single();
  if (ins.error) {
    await sb.storage.from("tally-inbox").remove([path]);
    return json({ error: ins.error.message }, 500);
  }
  await sb.from("tally_sync_state").upsert(state, { onConflict: "company" });
  console.log(JSON.stringify({ event: "tally_drop_stored", kind, bytes: buf.length, id: ins.data.id }));
  return json({ ok: true, id: ins.data.id, bytes: buf.length });
});
