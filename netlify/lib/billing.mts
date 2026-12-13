// Peak 301 referral billing.
//   buildEstimate(job, squares): from the EagleView square count, creates the estimate (Draft) addressed to the contractor,
//     using the JobNimbus estimate template (terms of service + signature block), updates Eddie's labor on his task,
//     and gives Gene/Shadie an APPROVE task plus an internal email (notify.mts). Nothing is sent to the contractor automatically.
//   createInvoiceFromEstimate(job, estimate): when the job reaches Job Completed, copies the estimate's lines into a
//     Net 5 invoice (PORTAL_NET_DAYS) addressed to the contractor. Sending stays a one-click step in JobNimbus.
import { notifyStaff } from "./notify.mts";
import { estimateTerms } from "./estimate-terms.mts";
import { accounts, env, fillContactIds, HttpError, jn, jnAll, peakSquares, type Account } from "./portal.mts";

const JN_BASE = "https://app.jobnimbus.com/api1";
// Price list item "Peak 301 Roof Rejuvenation": $85/SQ, one line. (Legacy item split it $65 material + $20 labor.)
// The contractor sees ONE line: "Peak 301 Rejuvenation", $85/SQ. Labor and Eddie's pay never appear on estimates or invoices.
const PRODUCT_NAME = "Peak 301 Roof Rejuvenation"; // price list: Material, SQ, $85
const LEGACY_PRODUCT_NAME = "Peak 301 Referral Partner Install";
const FALLBACK = { material: { cost: 14, price: 65 }, labor: { cost: 20, price: 20 } };
export const LABOR_PER_SQ = Number(Netlify.env.get("PORTAL_LABOR_PER_SQ") || 20);
export const NET_DAYS = Number(Netlify.env.get("PORTAL_NET_DAYS") || 7);
export const USERS = { gene: "m9n0ajnc1wl1dlw1e01d8t6", eddie: "f51ac41fcfb54674950809f89d42766f" }; // Shadie works under Gene's login

export async function jnWrite(method: "POST" | "PUT", path: string, body: unknown): Promise<any> {
  const key = Netlify.env.get("JOBNIMBUS_WRITE_KEY") || env("JOBNIMBUS_API_KEY");
  const res = await fetch(JN_BASE + path, {
    method,
    headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  if (!res.ok) throw new HttpError(502, `JobNimbus ${method} ${path} failed (${res.status}): ${text.slice(0, 400)}`);
  return text ? JSON.parse(text) : {};
}

export const money = (n: number) => n.toLocaleString("en-US", { style: "currency", currency: "USD" });
export const round2 = (n: number) => Math.round(n * 100) / 100;
const now = () => Math.floor(Date.now() / 1000);

export function contractorFor(job: any): Account | undefined {
  return accounts().find((a) => a.contactId && (job.related || []).some((r: any) => r.id === a.contactId));
}

/** Contractor first (they sign and pay), then the homeowner for reference. */
function relatedFor(job: any, acct?: Account) {
  const related: any[] = [{ id: job.jnid, type: "job", name: job.name }];
  if (acct?.contactId) related.push({ id: acct.contactId, type: "contact", name: acct.name });
  if (job.primary?.id && job.primary.id !== acct?.contactId) related.push({ id: job.primary.id, type: "contact", name: job.primary.name });
  return related;
}

export async function jobTasks(jobId: string): Promise<any[]> {
  const tasks = await jn("/tasks", { size: "100", filter: JSON.stringify({ must: [{ term: { "related.id": jobId } }] }) });
  return tasks.results || tasks.activity || tasks.tasks || [];
}

/** Adds a task unless one with the same title already exists on the job. */
export async function addTask(job: any, title: string, description: string, owner: string, dueDays = 1) {
  const existing = await jobTasks(job.jnid).catch(() => []);
  if (existing.some((t: any) => String(t.title || "") === title)) return null;
  const t = now();
  return jnWrite("POST", "/tasks", {
    title, description, record_type_name: "Task", related: [{ id: job.jnid }], owners: [{ id: owner }], date_start: t, date_end: t + dueDays * 86400,
  });
}

export async function setStatus(job: any, status: string) {
  if (job.status_name === status) return false;
  await jnWrite("PUT", `/jobs/${job.jnid}`, { status_name: status });
  return true;
}

// Add-on services the contractor picks on the assignment form. Partner prices; no cost is ever stored on the estimate.
export const WASH_PER_SQ = Number(Netlify.env.get("PORTAL_WASH_PER_SQ") || 35);
export const TUNEUP_PRICE = { standard: Number(Netlify.env.get("PORTAL_TUNEUP_STANDARD") || 375), heavy: Number(Netlify.env.get("PORTAL_TUNEUP_HEAVY") || 550) };
export type Scope = { wash: "gdrr" | "contractor" | "none"; tuneup: "standard" | "heavy" | "contractor" | "none" };

/** Reads the "Scope: wash=...; tuneup=..." line the intake writes into the job description. */
export function scopeFromJob(job: any): Scope {
  const m = String(job?.description || "").match(/Scope:\s*wash=(\w+);\s*tuneup=(\w+)/i);
  const wash = (m?.[1] || "none").toLowerCase(), tuneup = (m?.[2] || "none").toLowerCase();
  return {
    wash: wash === "gdrr" || wash === "contractor" ? wash : "none",
    tuneup: tuneup === "standard" || tuneup === "heavy" || tuneup === "contractor" ? tuneup : "none",
  } as Scope;
}

export async function buildEstimate(jobId: string, squares: number, opts: { skipEddie?: boolean; scope?: Partial<Scope> } = {}) {
  if (!(squares > 0 && squares < 1000)) throw new HttpError(400, "Enter the EagleView square count (for example 24.6).");
  const sq = round2(squares);
  const job = await jn(`/jobs/${encodeURIComponent(jobId)}`);
  if (!job?.jnid) throw new HttpError(404, "Job not found in JobNimbus.");
  const prior = (await jnAll("/v2/estimates").catch(() => [] as any[])).find(
    (e: any) => !e.is_archived && e.is_active !== false && !/void/i.test(String(e.status_name || "")) && (e.related || []).some((r: any) => r.id === job.jnid),
  );
  if (prior) throw new HttpError(409, `This job already has estimate #${prior.number}. Edit that one in JobNimbus, or void it first.`);
  // Keep the job record complete: the squares the estimate is built from go into the "Roof Squares" job field.
  if (Number(job["Roof Squares"]) !== sq)
    await jnWrite("PUT", `/jobs/${job.jnid}`, { "Roof Squares": sq }).catch((e) => console.error("Roof Squares update failed", e));
  const products = await jnAll("/v2/products", {}, 5).catch(() => [] as any[]);
  const product =
    products.find((p: any) => p.name === PRODUCT_NAME && p.is_active !== false) ||
    products.find((p: any) => p.name === LEGACY_PRODUCT_NAME && p.is_active !== false);
  const unit = product?.uoms?.find((u: any) => u.uom === "SQ") || product?.uoms?.[0] || FALLBACK;
  // A price-list item may carry its price in material, labor, or both; missing halves count as zero.
  const d = unit === FALLBACK ? 1 : 0;
  const mat = { cost: Number(unit.material?.cost ?? 14 * d), price: Number(unit.material?.price ?? 65 * d) };
  const lab = { cost: Number(unit.labor?.cost ?? 20 * d), price: Number(unit.labor?.price ?? 20 * d) };
  if (round2(mat.price + lab.price) !== 85 && !Netlify.env.get("PORTAL_PRICE_OVERRIDE_OK"))
    throw new HttpError(409, `Price list item "${product?.name || PRODUCT_NAME}" adds up to $${round2(mat.price + lab.price)}/SQ, not $85. Fix the price list before building estimates.`);

  await fillContactIds();
  const acct = contractorFor(job);
  const estimateTemplate = acct?.estimateTemplateId || Netlify.env.get("PORTAL_ESTIMATE_TEMPLATE_ID") || undefined;
  const amount = round2(sq * (mat.price + lab.price));
  const costTotal = 0;
  // One customer-facing line at the all-in square price. Internal cost stays in the cost field (not printed).
  const unitPrice = round2(mat.price + lab.price);
  // Internal cost for margin tracking only (material $14 + applicator labor); never printed on the document.
  const unitCost = 0; // never stored on contractor documents: no cost, markup or margin anywhere on the estimate
  const scope: Scope = { ...scopeFromJob(job), ...(opts.scope || {}) } as Scope;
  const item = {
    jnid: product?.jnid,
    name: product?.name || PRODUCT_NAME,
    description: "Peak 301 roof rejuvenation, priced per square from the EagleView measurement.",
    item_type: "material",
    uom: "SQ",
    quantity: sq,
    price: unitPrice,
    cost: unitCost,
    amount: round2(sq * unitPrice),
  };
  const items: any[] = [item];
  if (scope.wash === "gdrr") {
    const p = products.find((x: any) => x.name === "Roof Wash" && x.is_active !== false);
    items.push({ jnid: p?.jnid, name: p?.name || "Roof Wash", description: "Low-pressure soft wash of the roof before the Peak 301 application, per square.", item_type: "material", uom: "SQ", quantity: sq, price: WASH_PER_SQ, cost: 0, amount: round2(sq * WASH_PER_SQ) });
  }
  if (scope.tuneup === "standard" || scope.tuneup === "heavy") {
    const p = products.find((x: any) => x.name === "Shingle Tune Up" && x.is_active !== false);
    const price = TUNEUP_PRICE[scope.tuneup];
    const desc = scope.tuneup === "heavy" ? "Heavy roof tune-up: shingle repairs up to 1 bundle, pipe boot replacement, sealant." : "Standard roof tune-up: shingle repairs up to 1/2 bundle, pipe boot replacement, sealant.";
    items.push({ jnid: p?.jnid, name: p?.name || "Shingle Tune Up", description: desc, item_type: "material", uom: "Items", quantity: 1, price, cost: 0, amount: price });
  }
  const total = round2(items.reduce((t, i) => t + i.amount, 0));
  const estimate = await jnWrite("POST", "/v2/estimates", {
    related: relatedFor(job, acct),
    items,
    sections: [],
    subtotal: total,
    total,
    cost: costTotal,
    margin: 0,
    tax: 0,
    sales_rep: job.sales_rep || undefined,
    owners: job.owners || undefined,
    date_estimate: now(),
    status: 1,
    template_id: estimateTemplate,
    note: estimateTerms(NET_DAYS), // printed above the signature line: terms + acceptance (the layout's own sections do not come through the API)
  });

  // Eddie's task gets the confirmed labor.
  const labor = round2(sq * LABOR_PER_SQ);
  let eddieUpdated = false;
  try {
    if (!opts.skipEddie) for (const t of await jobTasks(job.jnid)) {
      if (!/eddie/i.test(String(t.title || ""))) continue;
      await jnWrite("PUT", `/tasks/${t.jnid}`, {
        description: `${t.description || ""}\n\nEagleView confirmed: ${sq} sq. Labor: ${sq} × $${LABOR_PER_SQ} = ${money(labor)}. Job price: ${money(total)} (estimate #${estimate.number ?? "—"}). Wait for the contractor's signature before scheduling.`.trim(),
      });
      eddieUpdated = true;
    }
  } catch (e) {
    console.error("Eddie task update failed", e);
  }
  // Review gate: nothing goes to the contractor until Gene or Shadie approves it. Both get notified.
  const primaryIsContractor = !!acct?.contactId && job.primary?.id === acct.contactId;
  const checks = [
    acct ? `Contractor: ${acct.name}` : "CONTRACTOR NOT MATCHED - check the job's contacts before sending",
    primaryIsContractor ? "" : `WATCH THE RECIPIENT: the job's primary contact is ${job.primary?.name || "not set"}, not the contractor. When you click Send, pick ${acct?.name || "the contractor"} - never the homeowner.`,
    sq < 10 || sq > 60 ? `Unusual size (${sq} sq) - compare against the EagleView report.` : "",
  ].filter(Boolean);
  const reviewBody = `Estimate #${estimate.number ?? ""} is built and waiting for approval. Review it, then click Send for signature.
${items.map((i) => `${i.name}: ${i.quantity} ${i.uom} × $${i.price} = ${money(i.amount)}`).join("\n")}
Total ${money(total)}. Eddie labor ${money(labor)} (internal). Net ${NET_DAYS} once invoiced.
Wash: ${scope.wash === "gdrr" ? "we wash" : scope.wash === "contractor" ? "contractor washes" : "none"} · Tune-up: ${scope.tuneup === "standard" || scope.tuneup === "heavy" ? "we do " + scope.tuneup : scope.tuneup === "contractor" ? "contractor does it" : "none"}
${checks.join("\n")}
When the contractor signs, the job moves to Scheduled and Eddie gets the production task automatically.`;
  await addTask(job, `APPROVE estimate #${estimate.number ?? ""} - ${job.name}`, reviewBody, USERS.gene, 0).catch((e) => console.error("review task failed", e));
  await notifyStaff(`Approve estimate #${estimate.number ?? ""} - ${job.name} (${money(total)})`, `${reviewBody}

Open the job: https://app.jobnimbus.com/job/${job.jnid}

Gene or Shadie - whoever gets to it first approves and sends.`).catch((e) => console.error("notify failed", e));

  return { squares: sq, price: total, scope, cost: costTotal, labor, contractor: acct?.name || null, estimateTemplate: estimateTemplate || null, estimate: { jnid: estimate.jnid, number: estimate.number }, eddieUpdated };
}

/** Copies the job's estimate into a Net 5 invoice addressed to the contractor. */
export type RewardsCredit = { rate: number; tier: string; quarter: string };

export async function createInvoiceFromEstimate(job: any, estimate: any, credit?: RewardsCredit | null) {
  await fillContactIds();
  const acct = contractorFor(job);
  const t = now();
  const items = (estimate.items || []).map((i: any) => {
    const { lineId, ...rest } = i;
    return rest;
  });
  // Partner Rewards: the tier earned last quarter comes off the Peak 301 line as a per-square credit.
  // JobNimbus only accepts price-list items on an invoice (no custom lines), so the credit lowers the price of the
  // Peak 301 install line itself and is spelled out in that line's description and in the invoice note.
  const line = items.find((i: any) => /^sq/i.test(String(i.uom || "")) && Number(i.quantity || 0) > 0 && !/wash|tune/i.test(String(i.name || "")));
  const sq = line ? round2(Number(line.quantity)) : 0;
  const rate = credit && credit.rate > 0 && line ? Math.min(credit.rate, Number(line.price || 0)) : 0;
  const off = round2(sq * rate);
  if (off > 0) {
    line.price = round2(Number(line.price) - rate);
    line.amount = round2(sq * line.price);
    line.description = `${line.description || ""}\nPartner Rewards credit applied: ${credit!.tier} tier earned in ${credit!.quarter}, $${rate} off per square on ${sq} squares (-${money(off)}).`.trim();
  }
  const subtotal = round2(Number(estimate.subtotal || 0) - off), total = round2(Number(estimate.total || 0) - off);
  return jnWrite("POST", "/v2/invoices", {
    related: relatedFor(job, acct),
    items,
    sections: estimate.sections || [],
    subtotal: off ? subtotal : estimate.subtotal,
    total: off ? total : estimate.total,
    cost: estimate.cost,
    margin: off && total ? round2(((total - Number(estimate.cost || 0)) / total) * 100) : estimate.margin,
    tax: estimate.tax || 0,
    sales_rep: job.sales_rep || undefined,
    owners: job.owners || undefined,
    date_invoice: t,
    date_due: t + NET_DAYS * 86400,
    terms: NET_DAYS,
    status: 1,
    template_id: acct?.invoiceTemplateId || Netlify.env.get("PORTAL_INVOICE_TEMPLATE_ID") || undefined,
    note: `Estimate #${estimate.number ?? ""} signed by ${acct?.name || "the contractor"}. Payment due Net ${NET_DAYS}.${off ? ` Partner Rewards credit applied: ${money(off)}.` : ""}`,
  });
}
