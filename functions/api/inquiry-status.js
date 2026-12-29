// The opaque receipt authorizes a single measurement claim. No guest data is returned.
// This route can neither deliver intake nor generate a remote event.
export async function onRequestPost({request,env}) {
  const origin = new URL(request.url).origin;
  const reply = value => Response.json(value,{headers:{"Cache-Control":"private, no-store"}});
  if (!env.MT_INQUIRY_DB || !["https://mindotours.com","https://www.mindotours.com"].includes(origin) ||
      request.headers.get("Origin") !== origin || request.headers.get("X-MT-Inquiry") !== "status" ||
      !request.headers.get("content-type")?.startsWith("application/json")) return reply({});
  try {
    const {ticket,eligible} = await request.json();
    if (typeof ticket !== "string" || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(ticket)) return reply({});
    const db=env.MT_INQUIRY_DB;
    const row=await db.prepare("SELECT intake,measurement,lang FROM mt_inquiry_receipts WHERE receipt=?").bind(ticket).first();
    if (row?.intake !== "confirmed") return reply({processing:row?.intake==="processing"});
    const result={confirmed:true};
    if (!["web_ready","qa_ready"].includes(row.measurement)) return reply(result);
    const allow=eligible===true && request.headers.get("Sec-GPC")!=="1" && request.headers.get("DNT")!=="1";
    const claim=await db.prepare(
      "UPDATE mt_inquiry_receipts SET measurement=? WHERE receipt=? AND intake='confirmed' AND measurement=?"
    ).bind(allow?"web_claimed":"skipped",ticket,row.measurement).run();
    if (allow && claim.success && claim.meta.changes===1) {
      result.dispatch=row.measurement==="qa_ready" ? "mt_inquiry_qa" : "generate_lead";
      result.lang=row.lang;
    }
    return reply(result);
  } catch {
    console.error("Mindo Tours status check unavailable.");
    return reply({});
  }
}
