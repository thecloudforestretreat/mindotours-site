import { reserve, settle, confirmed, measurementContext } from "../inquiry-receipt.js";

export async function onRequestPost(context) {
  const { request, env } = context;

  try {
    if (request.method !== "POST") {
      return json({ ok: false, message: "Method not allowed." }, 405);
    }

    if (!env.TURNSTILE_SECRET_KEY || !env.BOOK_TOUR_APPS_SCRIPT_URL || !env.CF_SHARED_SECRET) {
      console.error("Booking endpoint is missing one or more required environment variables.");
      return json({ ok: false, message: "The booking service is temporarily unavailable." }, 503);
    }

    const contentType = request.headers.get("content-type") || "";
    if (!contentType.toLowerCase().includes("multipart/form-data") && !contentType.toLowerCase().includes("application/x-www-form-urlencoded")) {
      return json({
        ok: false,
        message: "Unsupported content type. Submit the form as multipart/form-data or application/x-www-form-urlencoded."
      }, 400);
    }

    const formData = await request.formData();

    const honeypot = String(formData.get("website") || "").trim();
    if (honeypot) {
      return json({ ok: false, message: "Spam protection triggered." }, 400);
    }

    const turnstileToken = String(formData.get("cf-turnstile-response") || "").trim();
    if (!turnstileToken) {
      return json({ ok: false, message: "Missing Turnstile token." }, 400);
    }

    const ip =
      request.headers.get("CF-Connecting-IP") ||
      request.headers.get("x-forwarded-for") ||
      "";

    const verifyBody = new URLSearchParams();
    verifyBody.append("secret", env.TURNSTILE_SECRET_KEY);
    verifyBody.append("response", turnstileToken);
    if (ip) verifyBody.append("remoteip", ip);

    const verifyRes = await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded"
      },
      body: verifyBody.toString()
    });

    let verifyJson = {};
    try {
      verifyJson = await verifyRes.json();
    } catch (err) {
      console.error("Turnstile returned a non-JSON response.", verifyRes.status);
      return json({ ok: false, message: "Security verification is temporarily unavailable." }, 502);
    }

    if (!verifyRes.ok) {
      console.error("Turnstile verification request failed.", verifyRes.status);
      return json({ ok: false, message: "Security verification is temporarily unavailable." }, 502);
    }

    if (!verifyJson.success) {
      const errorCodes = normalizeErrorCodes(verifyJson["error-codes"]);
      console.warn("Turnstile verification failed.", errorCodes);
      return turnstileFailure(request, errorCodes);
    }

    if (!isAllowedTurnstileHostname(verifyJson.hostname, env.TURNSTILE_ALLOWED_HOSTNAMES)) {
      console.warn("Turnstile hostname was rejected.", verifyJson.hostname || "missing");
      return turnstileFailure(request, ["hostname-mismatch"]);
    }

    if (verifyJson.action && verifyJson.action !== "book_tour") {
      console.warn("Turnstile action was rejected.", verifyJson.action);
      return turnstileFailure(request, ["action-mismatch"]);
    }

    formData.set("cf_secret", env.CF_SHARED_SECRET);

    if (ip) {
      formData.set("ip_best_effort", ip);
    }

    const sourcePage = String(formData.get("source_page") || "").trim();
    if (!sourcePage) {
      formData.set("source_page", request.headers.get("Referer") || "");
    }

    const ua = request.headers.get("User-Agent") || "";
    if (!formData.get("user_agent") && ua) {
      formData.set("user_agent", ua);
    }

    formData.delete("cf-turnstile-response");
    formData.delete("website");

    // Strip the measurement envelope before passing the form to the existing destination.
    const measurement = measurementContext(request, formData, env.MT_GA4_MEASUREMENT_ID);
    let receipt;
    try {
      receipt = await reserve(env, formData);
    } catch {
      // A lost write acknowledgement must not cause the intake to be sent twice.
      console.error("Booking receipt unavailable before intake.");
      return bookingFailure(request, "receipt-unavailable", 503);
    }
    if (receipt?.duplicate) {
      if (receipt.status === "confirmed") return json({ ok: true, duplicate: true, confirmed: true });
      if (receipt.status === "rejected") return bookingFailure(request, "upstream-rejected", 502);
      return processing();
    }
    for (const key of ["mt_ga_client", "mt_ga_session", "mt_ga_permission", "mt_submission"]) formData.delete(key);

    // Keep the workflow key separate from attribution and the guest identity.
    formData.delete("submission_id");
    // The deployed booking sheet persists contact_intent_id, not arbitrary envelope fields.
    if (receipt) {
      formData.set("submission_id", receipt.id);
      formData.set("contact_intent_id", "ci_" + receipt.id);
    }
    const upstreamBody = new URLSearchParams();
    for (const [key, value] of formData.entries()) upstreamBody.append(key, String(value));
    const finish = async () => {
      let result, receiptState = "unknown", diagnostic = "upstream-unconfirmed";
      try {
        result = await fetchAppsScriptResult(env.BOOK_TOUR_APPS_SCRIPT_URL, upstreamBody);
        const body = JSON.parse(result.text);
        if (confirmed(result, body)) receiptState = "confirmed";
        else if (body?.ok === false) {
          receiptState = "rejected";
          diagnostic = "upstream-rejected";
        } else if (!result.upstreamRes.ok) diagnostic = "upstream-http-error";
      } catch {
        diagnostic = result ? "upstream-non-json" : "upstream-unreachable";
      }
      // Analytics failure must never change an accepted inquiry into a retry.
      const measurementTask = settle(env, receipt, receiptState, measurement)
        .catch(() => console.error("Booking receipt reconciliation needed."));
      context.waitUntil(measurementTask);
      if (receiptState === "confirmed") {
        if (measurement && env.MT_LEAD_DELIVERY === "web" && !env.MT_GA4_API_SECRET) await measurementTask;
        return json({ ok: true, confirmed: true });
      }
      console.warn("Inquiry not confirmed", diagnostic, result?.upstreamRes.status || 0);
      if (receiptState === "rejected") return bookingFailure(request, diagnostic, 502, result.upstreamRes.status);
      return processing();
    };
    // Attach before the first await so the same upstream work finishes even if
    // the phone disconnects or the slow-response branch wins the race.
    const completion = finish();
    context.waitUntil(completion.then(() => undefined));
    let timer;
    try {
      return await Promise.race([
        completion, new Promise(resolve => { timer = setTimeout(() => resolve(processing()), 7000); })
      ]);
    } finally {
      clearTimeout(timer);
    }
  } catch (err) {
    console.error("Server error while processing booking request.", err);
    return json({ ok: false, message: "Server error while processing booking request." }, 500);
  }
}

async function fetchAppsScriptResult(url, body) {
  const upstreamRes = await fetchAppsScriptWithRedirects(url, body);
  const text = await upstreamRes.text();
  return { upstreamRes, text };
}

function processing() {
  return json({ ok: true, accepted: true, processing: true, confirmed: false }, 202);
}

async function fetchAppsScriptWithRedirects(url, body) {
  let currentUrl = url;

  for (let attempt = 0; attempt < 3; attempt += 1) {
    const response = await fetch(currentUrl, {
      method: "POST",
      redirect: "manual",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded;charset=UTF-8"
      },
      body: body.toString()
    });

    if (response.status >= 200 && response.status < 300) return response;

    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const location = response.headers.get("Location");
      if (!location) return response;

      if ([301, 302, 303].includes(response.status)) {
        return fetch(location, { method: "GET", redirect: "follow" });
      }

      currentUrl = location;
      continue;
    }

    return response;
  }

  return new Response("Too many redirects", { status: 508 });
}

function bookingFailure(request, code, status = 502, upstreamStatus = 0) {
  const hostname = new URL(request.url).hostname.toLowerCase();
  const isStaging = hostname === "staging.mindotours.com" || hostname.endsWith(".mindotours-site.pages.dev");

  return json({
    ok: false,
    message: "The booking service could not process your request.",
    ...(isStaging ? {
      booking_error_code: code,
      upstream_status: Number(upstreamStatus) || undefined
    } : {})
  }, status);
}

function normalizeErrorCodes(value) {
  return Array.isArray(value) ? value.map((code) => String(code)) : [];
}

function turnstileFailure(request, errorCodes) {
  const hostname = new URL(request.url).hostname.toLowerCase();
  const isStaging = hostname === "staging.mindotours.com" || hostname.endsWith(".mindotours-site.pages.dev");

  return json({
    ok: false,
    message: "Security verification failed. Please try again.",
    ...(isStaging ? { turnstile_error_codes: errorCodes } : {})
  }, 403);
}

function isAllowedTurnstileHostname(hostname, configuredHostnames) {
  const normalized = String(hostname || "").trim().toLowerCase();
  if (!normalized) return false;

  const allowed = new Set([
    "mindotours.com",
    "www.mindotours.com",
    "staging.mindotours.com",
    "codex-mindotours-staging.mindotours-site.pages.dev"
  ]);

  String(configuredHostnames || "")
    .split(",")
    .map((value) => value.trim().toLowerCase())
    .filter(Boolean)
    .forEach((value) => allowed.add(value));

  return allowed.has(normalized) || /^[a-f0-9]{8}\.mindotours-site\.pages\.dev$/.test(normalized);
}

function json(obj, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store"
    }
  });
}
