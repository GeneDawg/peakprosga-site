// Turns a peakprosga.com assignment (Netlify form "PeakProsGA-Assignment") into JobNimbus records:
//   1. the contractor as the job's main contact (homeowner details live on the job; the homeowner becomes a
//      Customer related contact ONLY when the contractor ticked the consent box on a signed-in submission)
//   2. a Peak 301 Referral job (status Assigned) under the right contractor, with the form details filled in
//   3. a task for Shadie (who signs in as Gene) to order the EagleView QuickSquares report
//   4. a task for Eddie with the job price and labor pay ($20 per square, confirmed from EagleView)
// Writes use JOBNIMBUS_WRITE_KEY when set, otherwise JOBNIMBUS_API_KEY.
import { accounts, env, fillContactIds, HttpError, type Account } from "./portal.mts";

const JN_BASE = "https://app.jobnimbus.com/api1";
const USERS = {
  gene: "m9n0ajnc1wl1dlw1e01d8t6", // Shadie works under Gene's login
  eddie: "f51ac41fcfb54674950809f89d42766f",
};
const LABOR_PER_SQ = Number(Netlify.env.get("PORTAL_LABOR_PER_SQ") || 20);

export type Assignment = Record<string, string | undefined>;

async function jnWrite(method: "POST" | "PUT", path: string, body: unknown): Promise<any> {
  const key = Netlify.env.get("JOBNIMBUS_WRITE_KEY") || env("JOBNIMBUS_API_KEY");
  const res = await fetch(JN_BASE + path, {
    method,
    headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  if (!res.ok) throw new HttpError(502, `JobNimbus ${method} ${path} failed (${res.status}): ${text.slice(0, 300)}`);
  return text ? JSON.parse(text) : {};
}

const clean = (s: unknown) => String(s ?? "").replace(/\s+/g, " ").trim();
const domainOf = (email: string) => clean(email).toLowerCase().split("@")[1] || "";
const norm = (s: unknown) => clean(s).toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();

/** Which contractor sent this: by email domain first, then by company name. */
export function matchContractor(a: Assignment): Account | null {
  const domain = domainOf(a.contact_email || "");
  const company = norm(a.company);
  for (const acct of accounts()) {
    if (domain && (acct.emailDomains || []).map((d) => d.toLowerCase()).includes(domain)) return acct;
  }
  for (const acct of accounts()) {
    const names = [acct.name, ...(acct.contactNames || [])].map(norm);
    if (company && names.some((n) => n && (company.includes(n) || n.includes(company)))) return acct;
  }
  return null;
}

/** "123 Main St, Atlanta, GA 30301" -> parts. Falls back to the whole string on line 1. */
export function parseAddress(raw: string) {
  const s = clean(raw);
  const m = s.match(/^(.+?),\s*([^,]+?),\s*([A-Za-z]{2}|Georgia|South Carolina)\.?\s*(\d{5})?(?:-\d{4})?$/i);
  if (!m) return { address_line1: s, city: "", state_text: "", zip: "" };
  const st = m[3].length === 2 ? m[3].toUpperCase() : m[3];
  return { address_line1: m[1], city: m[2], state_text: st, zip: m[4] || "" };
}

function splitName(full: string) {
  const parts = clean(full).split(" ");
  if (parts.length === 1) return { first_name: parts[0] || "Homeowner", last_name: "" };
  return { first_name: parts.slice(0, -1).join(" "), last_name: parts[parts.length - 1] };
}

const money = (n: number) => n.toLocaleString("en-US", { style: "currency", currency: "USD" });
function parseMoney(s?: string): number | null {
  const n = Number(String(s ?? "").replace(/[^0-9.]/g, ""));
  return Number.isFinite(n) && n > 0 ? n : null;
}

/** Map the form's roof age to the JobNimbus "Roof Age" choices. */
function roofAge(v?: string): string | undefined {
  const s = clean(v).toLowerCase();
  if (s.startsWith("under 5")) return "0-5 Years";
  if (s.startsWith("5")) return "6-10 Years";
  if (s.startsWith("10")) return "11-15 Years";
  if (s.startsWith("15")) return "16-20 Years";
  if (s.startsWith("20")) return "21+ Years";
  return undefined;
}

/** Machine-readable scope from the form's wash and tune-up choices. */
export function scopeOf(a: Assignment): { wash: "gdrr" | "contractor" | "none"; tuneup: "standard" | "heavy" | "contractor" | "none" } {
  const w = clean(a.roof_wash).toLowerCase(), t = clean(a.tune_up).toLowerCase();
  const wash = /peak 301 pros/.test(w) ? "gdrr" : /contractor/.test(w) ? "contractor" : "none";
  const tuneup = /heavy/.test(t) ? "heavy" : /standard/.test(t) ? "standard" : /contractor/.test(t) ? "contractor" : "none";
  return { wash, tuneup };
}

export function summarize(a: Assignment, acct: Account | null) {
  const sq = Number(a.roof_size || 0) || null;
  const price = parseMoney(a.quoted_price);
  const lines = [
    `Peak 301 referral from ${acct ? acct.name : clean(a.company) + " (CONTRACTOR NEEDS REVIEW)"}`,
    `Submitted by: ${clean(a.contact_name)} · ${clean(a.contact_phone)} · ${clean(a.contact_email)}`,
    `Homeowner: ${clean(a.homeowner_name)} · ${clean(a.homeowner_phone)}${a.homeowner_email ? " · " + clean(a.homeowner_email) : ""}`,
    hasConsent(a) ? `Homeowner text/email consent: YES, attested by the contractor (${clean(a.consent_version) || "v?"}, ${clean(a.consent_timestamp) || "no timestamp"})` : "Homeowner text/email consent: NOT given - do not message the homeowner",
    `Property: ${clean(a.property_address)}`,
    `Roof size (contractor): ${sq ? sq + " sq" : "not given"} · Age: ${clean(a.roof_age) || "—"} · Type: ${clean(a.roof_type) || "—"}`,
    `Two story: ${clean(a.two_story) || "—"} · Steep pitch: ${clean(a.pitch) || "—"} · Damage: ${clean(a.damage) || "—"}`,
    `Quoted price: ${price ? money(price) : clean(a.quoted_price) || "—"}`,
    `Roof wash: ${clean(a.roof_wash) || "—"} · Tune-up: ${clean(a.tune_up) || "—"}`,
    `Requested service date: ${clean(a.service_date) || "—"}`,
    a.scope_notes ? `Notes: ${clean(a.scope_notes)}` : "",
    `Scope: wash=${scopeOf(a).wash}; tuneup=${scopeOf(a).tuneup}`,
  ].filter(Boolean);
  return { text: lines.join("\n"), sq, price };
}

/** The contractor ticked the form's consent box (Netlify sends a checked box as its value). */
export function hasConsent(a: Assignment): boolean {
  return /^(yes|on|true)$/i.test(clean(a.homeowner_text_consent));
}

const day = 86400;
const now = () => Math.floor(Date.now() / 1000);

// opts.account: the partner proven by their signed-in session. When given, it wins over name/email matching.
// opts.unverified: the form arrived without a valid partner sign-in; the job is created but flagged for Shadie
// and not attached to any contractor until a person checks it.
export async function createFromAssignment(a: Assignment, opts: { test?: boolean; account?: Account | null; unverified?: boolean } = {}) {
  await fillContactIds();
  let acct = opts.unverified ? null : opts.account || matchContractor(a);
  if (acct && !acct.contactId) acct = accounts().find((x) => x.key === acct!.key) || acct;
  const { text, sq, price } = summarize(a, acct);
  const addr = parseAddress(a.property_address || "");
  const tag = opts.test ? "TEST - " : opts.unverified ? "CHECK - " : "";

  // 1. Main contact = the contractor (our client: they sign the estimate and pay the invoice).
  //    The homeowner is assignment data on the job (description). Without the contractor's consent box they
  //    are NOT a JobNimbus contact, so nothing can message them (see 1b for the consent case). Only when no contractor is matched (unverified form)
  //    do we create a flagged placeholder contact so the job can exist until a person fixes it.
  let primaryId = acct?.contactId || null;
  let placeholder: any = null;
  if (!primaryId) {
    placeholder = await jnWrite("POST", "/contacts", {
      ...splitName(a.company || "Unmatched contractor"),
      display_name: `CHECK - ${clean(a.company) || "Unmatched contractor"} (set the real contractor as main contact)`,
      record_type_name: "Referral Partner",
      status_name: "New",
      description: "Placeholder: the assignment's contractor was not matched. Replace with the contractor's contact.",
      sales_rep: USERS.gene,
    });
    primaryId = placeholder.jnid;
  }

  // 1b. Homeowner as a Customer related contact, so the application-day texts/email can reach them.
  //     Only with the contractor's consent attestation AND a verified (signed-in) submission. Never fails the
  //     intake: if this step errors the job is still created and Shadie is told in the job description.
  let homeownerId: string | null = null;
  let homeownerNote = "";
  if (hasConsent(a) && !opts.unverified && (clean(a.homeowner_phone) || clean(a.homeowner_email))) {
    try {
      const ho = await jnWrite("POST", "/contacts", {
        ...splitName(a.homeowner_name || "Homeowner"),
        display_name: clean(a.homeowner_name) || "Homeowner",
        record_type_name: "Customer",
        mobile_phone: clean(a.homeowner_phone),
        email: clean(a.homeowner_email),
        address_line1: addr.address_line1,
        city: addr.city,
        state_text: addr.state_text,
        zip: addr.zip,
        description: `Homeowner on a Peak 301 referral from ${acct ? acct.name : clean(a.company)}. Consent to job-update texts/email attested by the contractor on the assignment form (${clean(a.consent_version)}, ${clean(a.consent_timestamp)}).`,
        sales_rep: USERS.gene,
      });
      homeownerId = ho.jnid;
    } catch (e) {
      console.error("homeowner contact failed", e);
      homeownerNote = "\nNOTE: the homeowner contact could not be created automatically. Add them as a Customer related contact by hand before turning on any homeowner messages.";
    }
  }

  // 2. Job under the contractor
  const related: { id: string }[] = [{ id: primaryId! }];
  if (homeownerId) related.push({ id: homeownerId });
  const fields: Record<string, unknown> = {};
  const age = roofAge(a.roof_age);
  if (age) fields["Roof Age"] = age;
  if (/asphalt/i.test(a.roof_type || "")) fields["Roof Type"] = "Asphalt Shingles";
  const job = await jnWrite("POST", "/jobs", {
    name: tag + (addr.address_line1 || clean(a.property_address)),
    record_type_name: "Peak 301 Referral",
    status_name: "Assigned",
    primary: { id: primaryId },
    related,
    ...addr,
    description: text + homeownerNote,
    source_name: acct?.sources?.[0],
    sales_rep: USERS.gene,
    ...fields,
  });

  // The JobNimbus "Homeowner Text Consent" field is what the homeowner automations check. Set in a separate
  // call so a field-format problem can never block the job itself.
  if (homeownerId) {
    try {
      await jnWrite("PUT", `/jobs/${job.jnid}`, { "Homeowner Text Consent": true });
    } catch (e) {
      console.error("could not set Homeowner Text Consent", e);
    }
  }

  // 3. Shadie: order EagleView
  const t = now();
  const shadie = await jnWrite("POST", "/tasks", {
    title: `${tag}Shadie: EagleView + estimate - ${addr.address_line1 || clean(a.property_address)}`,
    record_type_name: "Task",
    description: `1. Order the EagleView QuickSquares report for ${clean(a.property_address)} (contractor says ${sq ? sq + " sq" : "size not given"}).\n2. When it arrives, create the estimate on this job from the "Peak 301 Only" layout using the EagleView squares.\n3. Send it for signature to ${acct ? acct.name : "the contractor"}. The board moves to Estimate Sent, then Scheduled when they sign; Eddie gets the schedule task with labor at $${LABOR_PER_SQ}/sq.`,
    related: [{ id: job.jnid }],
    owners: [{ id: USERS.gene }],
    date_start: t,
    date_end: t + day,
  });

  // 4. Eddie: production with price and labor
  const labor = sq ? sq * LABOR_PER_SQ : null;
  const eddie = await jnWrite("POST", "/tasks", {
    title: `${tag}Eddie: schedule Peak 301 - ${addr.address_line1 || clean(a.property_address)}`,
    record_type_name: "Task",
    description: [
      `Peak 301 job for ${acct ? acct.name : clean(a.company)}.`,
      `Job price (quoted to contractor): ${price ? money(price) : clean(a.quoted_price) || "—"}`,
      `Labor: $${LABOR_PER_SQ}/sq × EagleView squares. Estimate from contractor's ${sq ?? "?"} sq = ${labor ? money(labor) : "—"} (confirm with the EagleView report).`,
      `Roof wash: ${clean(a.roof_wash) || "—"} · Tune-up: ${clean(a.tune_up) || "—"}`,
      `Requested date: ${clean(a.service_date) || "—"}`,
      a.scope_notes ? `Notes: ${clean(a.scope_notes)}` : "",
    ].filter(Boolean).join("\n"),
    related: [{ id: job.jnid }],
    owners: [{ id: USERS.eddie }],
    date_start: t,
    date_end: t + 2 * day,
  });

  return { contractor: acct?.key || null, primaryContact: primaryId, homeowner: homeownerId, placeholder: placeholder?.jnid || null, job: job.jnid, tasks: [shadie.jnid, eddie.jnid] };
}
