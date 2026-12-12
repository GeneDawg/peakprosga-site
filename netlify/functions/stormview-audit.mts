import type { Config } from "@netlify/functions";
import { jnAll } from "../lib/portal.mts";

// TEMPORARY read-only audit of StormView leads in GDRR's JobNimbus. Returns counts only (no names, addresses or phones).
// Changes nothing. Remove after use.
const blank = (v: unknown) => !String(v ?? "").trim();

export default async () => {
  try {
    let rows: any[] = [];
    let method = "filtered";
    try {
      rows = await jnAll("/contacts", { filter: JSON.stringify({ must: [{ term: { record_type_name: "StormView Lead" } }] }) }, 40);
    } catch {
      rows = [];
    }
    if (!rows.length) {
      method = "all contacts, filtered here";
      rows = (await jnAll("/contacts", {}, 60)).filter((c: any) => /stormview/i.test(String(c.record_type_name || "")));
    }
    rows = rows.filter((c: any) => /stormview/i.test(String(c.record_type_name || "")));
    const live = rows.filter((c: any) => !c.is_archived && c.is_active !== false);
    const count = (f: (c: any) => boolean) => live.filter(f).length;
    const tally = (key: (c: any) => string) => {
      const m: Record<string, number> = {};
      for (const c of live) { const k = key(c) || "(blank)"; m[k] = (m[k] || 0) + 1; }
      return Object.fromEntries(Object.entries(m).sort((a, b) => b[1] - a[1]));
    };
    const phone = (c: any) => c.mobile_phone || c.home_phone || c.work_phone;
    return Response.json({
      method,
      totalStormViewContacts: rows.length,
      activeNotArchived: live.length,
      missingStreetAddress: count((c) => blank(c.address_line1)),
      missingCity: count((c) => blank(c.city)),
      missingState: count((c) => blank(c.state_text)),
      missingZip: count((c) => blank(c.zip)),
      fullAddress: count((c) => !blank(c.address_line1) && !blank(c.city) && !blank(c.state_text) && !blank(c.zip)),
      missingAnyPhone: count((c) => blank(phone(c))),
      missingEmail: count((c) => blank(c.email)),
      missingRoofReportLink: count((c) => blank(c.website)),
      hasJob: count((c) => Array.isArray(c.related) && c.related.some((r: any) => r.type === "job")),
      byStatus: tally((c) => String(c.status_name || "")),
      byCity: tally((c) => String(c.city || "").trim()),
      byLeadSource: tally((c) => String(c.source_name || "")),
    }, { headers: { "cache-control": "no-store", "x-robots-tag": "noindex" } });
  } catch (e: any) {
    return Response.json({ error: String(e?.message || e).slice(0, 300) }, { status: 500 });
  }
};

export const config: Config = { path: "/api/stormview-audit", method: "GET" };
