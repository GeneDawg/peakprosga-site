import type { Config } from "@netlify/functions";
import { createHash } from "node:crypto";
import { jnAll, env } from "../lib/portal.mts";

// TEMPORARY, token-protected. Updates GDRR StormView Lead contacts (lead source, texting opt-out, damage note). Remove after use.
const HASH = "1d13867ef85f19ac83c616076b331fd1685de21f017ba9977720a1ae6acc57a1";
const BASE = "https://app.jobnimbus.com/api1";
const ok = (req: Request) => createHash("sha256").update(req.headers.get("x-run-token") || "").digest("hex") === HASH;
const H = () => ({ Authorization: "Bearer " + env("JOBNIMBUS_API_KEY"), "Content-Type": "application/json" });
const svContacts = async () => (await jnAll("/contacts", {}, 60)).filter((c: any) => /stormview/i.test(String(c.record_type_name || "")) && !c.is_archived);

export default async (req: Request) => {
  if (!ok(req)) return new Response("no", { status: 404 });
  try {
    const rows = await svContacts();
    if (req.method === "GET") {
      const pick = (c: any) => Object.fromEntries(Object.entries(c).filter(([k]) => /sms|text|opt|source|desc|tag|consent|dnc|note|website/i.test(k)));
      const withSrc = rows.find((c: any) => c.source_name);
      const nk = (c: any) => String(c.address_line1 || "").toLowerCase().replace(/[^a-z0-9 ]/g, "").replace(/\s+/g, " ").trim() + "|" + String(c.zip || "").slice(0, 5);
      return Response.json({ addrKeys: rows.map(nk), count: rows.length, keys: Object.keys(rows[0] || {}), sample: pick(rows[0] || {}), withSource: withSrc ? pick(withSrc) : null });
    }
    const body = await req.json();
    const dry = body.dryRun !== false;
    const data: Record<string, any> = body.data || {};   // normalized street -> [type,hail,wind,total,date,permit,city,zip]
    const patch: Record<string, any> = body.patch || {}; // fields set on every contact
    const nstreet = (s: any) => String(s || "").toLowerCase().replace(/[^a-z0-9 ]/g, "").replace(/\s+/g, " ").trim();
    let matched = 0, updated = 0, cityFixed = 0; const errors: string[] = []; const unmatched: string[] = [];
    const todo = rows.slice(body.offset || 0, (body.offset || 0) + (body.limit || 1000));
    for (const c of todo) {
      const d = data[nstreet(c.address_line1)];
      const upd: Record<string, any> = { ...patch };
      if (d) {
        matched++;
        const [lt, h, w, t, dt, perm, city, zip] = d;
        const note = "StormView damage: " + (lt === "NONE" ? "none flagged" : String(lt).replace("_", " + ")) + " (hail indicators " + h + ", wind " + w + ", total " + t + ")" + (dt ? "; drone photo " + dt : "") + (perm ? "; roof permit " + perm : "") + ". Report link expired (StormView canceled Dec 2026).";
        let cur = String(c.description || "");
        if (!dry) { const g = await fetch(BASE + "/contacts/" + c.jnid, { headers: H() }); if (g.ok) cur = String((await g.json()).description || ""); else { errors.push(c.jnid + ":read " + g.status); continue; } }
        if (!cur.includes("StormView damage:")) upd.description = (cur ? cur + "\n\n" : "") + note;
        if (city && (c.city !== city || String(c.zip || "").slice(0, 5) !== zip)) { upd.city = city; upd.zip = zip; cityFixed++; }
      } else unmatched.push(String(c.address_line1 || ""));
      if (dry) continue;
      const r = await fetch(BASE + "/contacts/" + c.jnid, { method: "PUT", headers: H(), body: JSON.stringify(upd) });
      if (r.ok) updated++; else errors.push(c.jnid + ":" + r.status + ":" + (await r.text()).slice(0, 120));
    }
    return Response.json({ dry, total: rows.length, processed: todo.length, matched, cityFixed, updated, unmatched: unmatched.slice(0, 20), errors: errors.slice(0, 10) });
  } catch (e: any) {
    return Response.json({ error: String(e?.message || e).slice(0, 300) }, { status: 500 });
  }
};
export const config: Config = { path: "/api/stormview-fix", method: ["GET", "POST"] };
