// A receipt covers one submit intent, including a retry after a lost response.
// The intake destination stays authoritative. Never infer a booking or payment.
const ticketPattern = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;

// Classify internal aliases once per intake. Do not store the address in the ledger.
function isInternalTest(form) {
  return /^admin\+mtqa[\w-]*@mindobirdwatching\.com$/i.test(String(form.get("email") || "").trim());
}

export function measurementContext(request, form, measurementId) {
  const host = new URL(request.url).hostname;
  const cid = form.get("mt_ga_client");
  const sid = form.get("mt_ga_session");
  if (!["mindotours.com", "www.mindotours.com"].includes(host) ||
      request.headers.get("Sec-GPC") === "1" || request.headers.get("DNT") === "1" ||
      form.get("mt_ga_permission") !== "granted" || !/^G-[A-Z0-9]{6,18}$/.test(measurementId) ||
      !/^\d{1,14}\.\d{1,14}$/.test(cid) || !/^[1-9]\d{8,11}$/.test(sid)) return null;
  const qa = isInternalTest(form);
  return { client_id: cid, session_id: Number(sid), qa };
}

export async function reserve(env, form) {
  const id = form.get("mt_submission");
  const lang = form.get("page_language") === "es" ? "es" : "en";
  if (!id) return null; // Prior cached client sends no measurement envelope.
  if (!ticketPattern.test(id)) throw new Error("Bad request marker");
  // Never use a browser-supplied source URL, email or name as a database key.
  const db = env.MT_INQUIRY_DB;
  if (!db) {
    console.error("Missing intake receipt database. Measurement suppressed.");
    return null;
  }
  const created = Math.floor(Date.now()/1000);
  const result = await db.prepare(
    "INSERT INTO mt_inquiry_receipts (receipt, created_at, lang, is_qa) VALUES (?, ?, ?, ?) ON CONFLICT(receipt) DO NOTHING"
  ).bind(id, created, lang, isInternalTest(form) ? 1 : 0).run();
  if (!result.success) throw new Error("Receipt reservation unavailable");
  if (result.meta.changes === 1) return {id, lang, created};
  const row = await db.prepare("SELECT intake FROM mt_inquiry_receipts WHERE receipt=?").bind(id).first();
  return { duplicate:true, status:row?.intake || "unknown" };
}

export async function settle(env, receipt, status, measurement) {
  if (!receipt || receipt.duplicate) return;
  const configured = !!env.MT_GA4_API_SECRET;
  const useTag = !configured && env.MT_LEAD_DELIVERY === "web";
  const mode = status !== "confirmed" ? "none" : !measurement ? "skipped" : configured ? "sending" : useTag ? (measurement.qa ? "qa_ready" : "web_ready") : "not_configured";
  const claim = await env.MT_INQUIRY_DB.prepare(
    "UPDATE mt_inquiry_receipts SET intake=?, measurement=? WHERE receipt=? AND intake='processing'"
  ).bind(status, mode, receipt.id).run();
  if (!claim.success || claim.meta.changes !== 1 || mode !== "sending") return;

  // One owner, one dispatch. Never replay a response lost in transit.
  const lang = receipt.lang;
  const route = lang === "es" ? "/es/reservar-tour/" : "/book-tour/";
  const payload = {
    client_id: measurement.client_id,
    consent: { ad_user_data:"DENIED", ad_personalization:"DENIED" },
    events: [{name:measurement.qa ? "mt_inquiry_qa" : "generate_lead", params:{
      session_id:measurement.session_id, engagement_time_msec:1,
      content_language:lang, page_language:lang, form_id:"bookTourForm", lead_type:"tour_request",
      page_location:"https://mindotours.com"+route, page_path:route, source_site:"mindotours"
    }}]
  };
  const target = new URL("https://www.google-analytics.com/mp/collect");
  target.searchParams.set("measurement_id", env.MT_GA4_MEASUREMENT_ID);
  target.searchParams.set("api_secret", env.MT_GA4_API_SECRET);
  // Pages' current compatibility date rejects redirect="error" before fetch.
  // Manual mode prevents forwarding the private query to another origin.
  let result;
  try {
    const r = await fetch(target.toString(), {method:"POST", redirect:"manual", headers:{"Content-Type":"application/json"},
      body:JSON.stringify(payload), signal:AbortSignal.timeout(4500)});
    result = r.ok ? "sent" : "failed";
  } catch { result = "uncertain"; }
  // A transport ACK only. Reconcile the processed GA4 event count separately.
  await env.MT_INQUIRY_DB.prepare(
    "UPDATE mt_inquiry_receipts SET measurement=? WHERE receipt=? AND measurement='sending'"
  ).bind(result,receipt.id).run();
  if (result !== "sent") console.error("Mindo Tours lead transport",result);
}

export function confirmed(result, decoded) {
  return result.upstreamRes.ok && result.upstreamRes.status !== 202 &&
    decoded?.ok === true && !decoded.processing && !decoded.queued && !decoded.pending &&
    decoded.success !== false && decoded.confirmed !== false && decoded.saved !== false &&
    (!decoded.status || ["ok","success","confirmed","saved","received"].includes(decoded.status)) &&
    !decoded.duplicate && !decoded.error;
}
