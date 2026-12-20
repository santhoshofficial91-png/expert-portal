// Edge function: tally-drop  (verify_jwt = false; protected by a key)
// 20-12-2026: called by ExpertOne_TallySend.tdl when someone presses Ctrl+K on the Day Book or a voucher register in
// TallyPrime ("HTTP Post", key in ?k=, Tally reads only XML with <HEADER><STATUS>1</STATUS>; ?r=xml).
// The key is checked against the TALLY_DROP_KEY secret or the SHA-256 kept in public.tally_drop_keys.
//   POST ?co=<Tally company or short name>&kind=vouchers&from=YYYYMMDD&to=YYYYMMDD   body: Tally XML (UTF-8/UTF-16, gzip allowed)
//   POST/GET ?co=..&kind=ping                                                    only "Tally can reach ExpertOne"
// 20-12-2026: the TDL also sends each voucher right after it is saved (created or altered), in a short form
// (<ENVELOPE><VOUCHER>…); normalizeOneVoucher() turns it into a Day Book-style file before it is stored.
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
// ExpertOne_TallySend.tdl sends ONE saved voucher in a short form (<ENVELOPE><VOUCHER>...</VOUCHER></ENVELOPE>,
// fields in Tally's own tag names). This turns it into the shape of a Tally Day Book export, which the app imports:
// envelope + company, VCHTYPE on <VOUCHER>, Dr amounts with "-", an invoice keeps only party + tax ledgers
// (the sales/purchase ledger is in the item lines), each item once (Stock Journal: In/Out lines only).
function normalizeOneVoucher(text: string): string | null {
  if (/<IMPORTDATA[\s>]/.test(text) || !/<VOUCHER>/.test(text)) return null;   // a Day Book export: keep as it is
  const tag = (b: string, t: string) => { const m = b.match(new RegExp("<" + t + ">([^<]*)</" + t + ">")); return m ? m[1].trim() : ""; };
  const blocks = (b: string, t: string) => [...b.matchAll(new RegExp("<" + t.replace(/\./g, "\\.") + ">[\\s\\S]*?</" + t.replace(/\./g, "\\.") + ">", "g"))].map((m) => m[0]);
  const num = (v: string) => String(v).replace(/,/g, "").replace(/^-/, "").trim();
  const signAll = (b: string, neg: boolean) => b.replace(/<AMOUNT>([^<]*)<\/AMOUNT>/g, (_: string, v: string) => { const n = num(v); return `<AMOUNT>${n && neg ? "-" + n : n}</AMOUNT>`; });
  let company = "";
  const out = blocks(text, "VOUCHER").map((v: string) => {
    company = company || tag(v, "SVCURRENTCOMPANY");
    const vt = tag(v, "VOUCHERTYPENAME"), isInv = /^yes$/i.test(tag(v, "ISINVOICE")), isSJ = /stock\s*journal/i.test(vt);
    let body = v.replace(/^<VOUCHER>|<\/VOUCHER>$/g, "").replace(/<EOXHNONE>[^<]*<\/EOXHNONE>/g, "").replace(/<SVCURRENTCOMPANY>[^<]*<\/SVCURRENTCOMPANY>/g, "");
    // items: Stock Journal = In/Out lines; others = All Inventory Entries
    const drop = isSJ ? ["ALLINVENTORYENTRIES.LIST"] : ["INVENTORYENTRIESIN.LIST", "INVENTORYENTRIESOUT.LIST"];
    drop.forEach((t: string) => blocks(body, t).forEach((b: string) => { body = body.replace(b, ""); }));
    const accNames = new Set(blocks(body, "ACCOUNTINGALLOCATIONS.LIST").map((b) => tag(b, "LEDGERNAME").toLowerCase()));
    ["ALLINVENTORYENTRIES.LIST", "INVENTORYENTRIESIN.LIST", "INVENTORYENTRIESOUT.LIST"].forEach((t) => blocks(body, t).forEach((b: string) => {
      body = body.replace(b, signAll(b, /^yes$/i.test(tag(b, "ISDEEMEDPOSITIVE")))); }));
    // ledgers: one list only; Dr = "-"; invoice: no sales/purchase ledger line
    const all = blocks(body, "ALLLEDGERENTRIES.LIST");
    if (all.length) blocks(body, "LEDGERENTRIES.LIST").forEach((b: string) => { body = body.replace(b, ""); });
    [...all, ...(all.length ? [] : blocks(body, "LEDGERENTRIES.LIST"))].forEach((b: string) => {
      const party = /^yes$/i.test(tag(b, "ISPARTYLEDGER"));
      if (isInv && !party && accNames.has(tag(b, "LEDGERNAME").toLowerCase())) { body = body.replace(b, ""); return; }
      body = body.replace(b, signAll(b, /^yes$/i.test(tag(b, "ISDEEMEDPOSITIVE"))));
    });
    // Additional Details of a ledger line (our ECS TDL): <EOENQ.LIST><ORDERNO/><AMT/><RMK/></EOENQ.LIST> ->
    // the UDF aggregate as Tally exports it (index 1894: Order/Enquiry No 1895, Amount 1896, Remarks 1897)
    body = body.replace(/<EOENQ\.LIST>([\s\S]*?)<\/EOENQ\.LIST>/g, (_: string, b: string) => {
      const no = tag(b, "ORDERNO"), am = num(tag(b, "AMT")), rm = tag(b, "RMK");
      if (!no && !am) return "";
      const u = (n: string, ix: number, v: string) => `<UDF:${n}.LIST INDEX="${ix}"><UDF:${n}>${v}</UDF:${n}></UDF:${n}.LIST>`;
      return `<UDF:ECS_ADDSUBFORMAGG.LIST INDEX="1894">${u("ECS_ORDERNOUDF", 1895, no)}${u("ECS_AMTUDF", 1896, am)}${u("ECS_REMARKSUDF", 1897, rm)}</UDF:ECS_ADDSUBFORMAGG.LIST>`;
    });
    const amt = tag(body, "AMOUNT");   // voucher total: plain number
    body = body.replace(/^(\s*[\s\S]*?)<AMOUNT>[^<]*<\/AMOUNT>/, (m0: string, pre: string) => pre.includes(".LIST>") ? m0 : `${pre}<AMOUNT>${num(amt)}</AMOUNT>`);
    const esc = (s: string) => s.replace(/"/g, "&quot;");
    return `<TALLYMESSAGE xmlns:UDF="TallyUDF"><VOUCHER VCHTYPE="${esc(vt)}" ACTION="Create">${body}</VOUCHER></TALLYMESSAGE>`;
  });
  if (!out.length) return null;
  return `<ENVELOPE><HEADER><TALLYREQUEST>Import Data</TALLYREQUEST></HEADER><BODY><IMPORTDATA><REQUESTDESC><REPORTNAME>Vouchers</REPORTNAME>` +
    `<STATICVARIABLES><SVCURRENTCOMPANY>${company}</SVCURRENTCOMPANY></STATICVARIABLES></REQUESTDESC><REQUESTDATA>${out.join("")}</REQUESTDATA></IMPORTDATA></BODY></ENVELOPE>`;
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
  let text = (u16 ? new TextDecoder("utf-16le") : new TextDecoder()).decode(buf);
  // one saved voucher sent by the TDL (On Form Accept): make it a Day Book-style file
  const one = normalizeOneVoucher(text);
  if (one) { text = one; buf = new TextEncoder().encode(one); }
  const nVch = (text.match(/<VOUCHER[\s>]/g) || []).length;
  if (kind === "vouchers" && nVch === 0) {
    state.note = "Sent, but there was no voucher in it (wrong period, or a TDL hides vouchers from export)";
    await sb.from("tally_sync_state").upsert(state, { onConflict: "company" });
    console.log(JSON.stringify({ event: "tally_drop_no_vouchers", bytes: buf.length }));
    return reply({ error: "no voucher in the data sent" }, 422);
  }

  const slug = company.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "company";
  const now = new Date();
  const path = `${slug}/${now.toISOString().slice(0, 10)}/${now.getTime()}-${one ? "saved" : kind}.xml`;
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
