(function () {
  "use strict";

  function initCarousel(root) {
    var track = root.querySelector(".carouselTrack");
    var slides = Array.prototype.slice.call(root.querySelectorAll(".carouselSlide"));
    var dots = Array.prototype.slice.call(root.querySelectorAll(".dot"));
    var prev = root.querySelector("[data-prev]");
    var next = root.querySelector("[data-next]");
    var count = root.querySelector("[data-count]");
    if (!track || !slides.length) return;
    var index = 0;
    var timer = null;
    function render() {
      track.style.transform = "translateX(-" + (index * 100) + "%)";
      dots.forEach(function (dot, i) { dot.classList.toggle("is-active", i === index); });
      if (count) count.textContent = (index + 1) + " / " + slides.length;
    }
    function go(step) { index = (index + step + slides.length) % slides.length; render(); }
    function stop() { if (timer) { clearInterval(timer); timer = null; } }
    function start() { stop(); timer = setInterval(function () { go(1); }, 3600); }
    if (prev) prev.addEventListener("click", function () { go(-1); start(); });
    if (next) next.addEventListener("click", function () { go(1); start(); });
    root.addEventListener("mouseenter", stop);
    root.addEventListener("mouseleave", start);
    root.addEventListener("focusin", stop);
    root.addEventListener("focusout", start);
    render();
    start();
  }

  function titleCaseName(value) {
    return String(value || "").toLowerCase().replace(/\b([a-záéíóúñü])/g, function (match) {
      return match.toUpperCase();
    });
  }

  function initForm(form) {
    var startDate = document.getElementById("startDate");
    var endDate = document.getElementById("endDate");
    var datesCombined = document.getElementById("datesCombined");
    var sourcePage = document.getElementById("sourcePage");
    var uaField = document.getElementById("uaField");
    var tsStart = document.getElementById("tsStart");
    var submitBtn = document.getElementById("submitBtn");
    var successEl = document.getElementById("formSuccessMsg");
    var errorEl = document.getElementById("formErrorMsg");
    var labels = {
      submit: form.dataset.submitLabel || "Send Booking Request",
      sending: form.dataset.sendingLabel || "Sending Request...",
      pending: form.dataset.language === "es" ? "Tu solicitud sigue en proceso. Espera el correo de confirmación antes de volver a enviarla." :
        "Your request is still processing. Please wait for a confirmation email before submitting again.",
      dateError: form.dataset.dateError || "Please choose at least one date before sending your request.",
      securityError: form.dataset.securityError || "Please complete the security check and try again.",
      genericError: form.dataset.genericError || "We could not submit the request right now. Please try again, or use WhatsApp or email instead.",
      dateJoiner: form.dataset.dateJoiner || " to "
    };

    function todayIso() {
      var date = new Date();
      return date.getFullYear() + "-" + String(date.getMonth() + 1).padStart(2, "0") + "-" + String(date.getDate()).padStart(2, "0");
    }
    function applyDateMins() {
      var min = todayIso();
      if (startDate) startDate.min = min;
      if (endDate) endDate.min = min;
    }
    function syncDates() {
      var start = startDate && startDate.value ? startDate.value : "";
      var end = endDate && endDate.value ? endDate.value : "";
      if (start && endDate) {
        endDate.min = start;
        if (end && end < start) { endDate.value = start; end = start; }
      }
      if (start && end && start !== end) datesCombined.value = start + labels.dateJoiner + end;
      else datesCombined.value = start || end || "";
    }
    function resetMessages() {
      if (successEl) successEl.style.display = "none";
      if (errorEl) errorEl.style.display = "none";
    }
    function showError(message) {
      if (!errorEl) return;
      errorEl.textContent = message;
      errorEl.style.display = "block";
    }
    function setSubmitting(state) {
      if (!submitBtn) return;
      submitBtn.disabled = state;
      submitBtn.textContent = state ? labels.sending : labels.submit;
    }

    ["firstName", "lastName"].forEach(function (id) {
      var field = document.getElementById(id);
      if (field) field.addEventListener("blur", function () { field.value = titleCaseName(field.value.trim()); });
    });
    applyDateMins();
    if (startDate) startDate.addEventListener("change", syncDates);
    if (endDate) endDate.addEventListener("change", syncDates);

    var submitting = false;
    var ticket = "";
    var revision = 0;
    // Never fire from a success banner. A saved receipt can authorize ONE
    // web event when server Measurement Protocol is not enabled.
    function observeReceipt(ref, pending, canMeasure) {
      function eligible() {
        return !!(canMeasure && window.MT_ANALYTICS && window.MT_ANALYTICS.leadAllowed());
      }
      async function inspect(attempt) {
        try {
          var res = await fetch("/api/inquiry-status", {
            method:"POST", cache:"no-store", credentials:"same-origin", redirect:"error",
            headers:{"Content-Type":"application/json","X-MT-Inquiry":"status"},
            body:JSON.stringify({ticket:ref,eligible:eligible()})
          });
          if (!res.ok) return;
          var check = await res.json();
          if (check.processing && attempt < 4) {
            setTimeout(function () { inspect(attempt + 1); }, 1500 * (attempt + 1));
            return;
          }
          if (check.confirmed !== true) return;
          if (pending && ticket === ref && successEl) {
            successEl.textContent = originalSuccess;
            successEl.style.display = "block";
            if (!submitting) {
              form.reset();
              ticket = "";
              var field = form.querySelector('input[name="contact_intent_id"]');
              if (field) field.value = "";
              if (datesCombined) datesCombined.value = "";
              applyDateMins();
            }
          }
          if (!eligible() || typeof window.gtag !== "function" ||
              !["generate_lead","mt_inquiry_qa"].includes(check.dispatch) ||
              check.lang !== form.dataset.language) return;
          window.gtag("event", check.dispatch, {
            send_to: window.MT_SITE_CONFIG.analytics.ga4MeasurementId,
            content_language:check.lang, page_language:check.lang,
            form_id:"bookTourForm",lead_type:"tour_request",source_site:"mindotours",
            page_location:window.location.origin + window.location.pathname
          });
        } catch (_) { /* Never resubmit an accepted inquiry to repair measurement. */ }
      }
      if (pending) setTimeout(function () { inspect(0); }, 1400);
      else if (canMeasure) inspect(0);
    }
    var originalSuccess = successEl && successEl.textContent;
    function editInquiry(event) {
      if (!event.target.name || event.target.name === "cf-turnstile-response" ||
          event.target.type === "hidden") return;
      revision++;
      ticket = "";
      if (!submitting) resetMessages();
    }
    form.addEventListener("input", editInquiry);
    form.addEventListener("change", editInquiry);

    // Submission must still work if the measurement script arrives late or fails.
    function leadSession() {
      return new Promise(function (resolve) {
        function complete(value) {
          clearTimeout(stop);
          window.removeEventListener("mt:analytics-ready", ready);
          resolve(value);
        }
        function ready() {
          window.removeEventListener("mt:analytics-ready", ready);
          try {
            Promise.resolve(window.MT_ANALYTICS.leadContext()).then(complete, function () { complete(null); });
          } catch (_) { complete(null); }
        }
        var stop = setTimeout(function () { complete(null); }, 850);
        if (window.MT_ANALYTICS) ready();
        else window.addEventListener("mt:analytics-ready", ready, {once:true});
      });
    }

    form.addEventListener("submit", async function (event) {
      event.preventDefault();
      if (submitting) return;
      resetMessages();
      syncDates();
      if (sourcePage) sourcePage.value = window.location.origin + window.location.pathname;
      if (uaField) uaField.value = navigator.userAgent || "";
      if (tsStart) tsStart.value = String(Date.now());
      if (!form.checkValidity()) {
        form.reportValidity();
        return;
      }
      if (!datesCombined.value) { showError(labels.dateError); return; }
      if (window.MT_ANALYTICS && typeof window.MT_ANALYTICS.decorateForm === "function") {
        try { window.MT_ANALYTICS.decorateForm(form); } catch (_) { /* Keep intake available. */ }
      }
      var formData = new FormData(form);
      if (!formData.get("cf-turnstile-response")) { showError(labels.securityError); return; }
      submitting = true;
      var sentRevision = revision;
      setSubmitting(true);
      try {
        if (!ticket) {
          // Older mobile WebViews can have getRandomValues without randomUUID.
          ticket = window.crypto.randomUUID ? window.crypto.randomUUID() :
            "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, function (ch) {
              var bits = window.crypto.getRandomValues(new Uint8Array(1))[0] & 15;
              return (ch === "x" ? bits : (bits & 3) | 8).toString(16);
            });
        }
        formData.set("mt_submission", ticket);
        var session = await leadSession();
        if (session && window.MT_ANALYTICS && typeof window.MT_ANALYTICS.leadAllowed === "function" &&
            window.MT_ANALYTICS.leadAllowed()) {
          formData.set("mt_ga_client", String(session.client_id));
          formData.set("mt_ga_session", String(session.session_id));
          formData.set("mt_ga_permission", "granted");
        }
        var response = await fetch("/api/book-tour", { method: "POST", body: formData });
        var data;
        try { data = await response.json(); } catch (jsonError) { data = {}; }
        if (response.status === 202 && data && data.ok === true && data.processing === true) {
          if (successEl) {
            successEl.textContent = labels.pending;
            successEl.style.display = "block";
          }
          observeReceipt(formData.get("mt_submission"), true, formData.has("mt_ga_permission"));
          // Keep the ticket on a slow result. A retry checks the same inquiry.
          return;
        }
        if (response.status !== 200 || !data || data.ok !== true || data.confirmed !== true) {
          if (data && data.booking_error_code === "upstream-rejected") ticket = "";
          data = data || {};
          var diagnostic = "";
          if (window.location.hostname === "staging.mindotours.com" && Array.isArray(data.turnstile_error_codes) && data.turnstile_error_codes.length) {
            diagnostic = " [" + data.turnstile_error_codes.join(", ") + "]";
          }
          if (window.location.hostname === "staging.mindotours.com" && data.booking_error_code) {
            diagnostic = " [" + data.booking_error_code + (data.upstream_status ? ": " + data.upstream_status : "") + "]";
          }
          throw new Error((data.message || labels.genericError) + diagnostic);
        }
        if (successEl) {
          successEl.textContent = originalSuccess;
          successEl.style.display = "block";
        }
        observeReceipt(formData.get("mt_submission"), false, formData.has("mt_ga_permission"));
        if (sentRevision === revision) {
          form.reset();
          ticket = "";
          var intent = form.querySelector('input[name="contact_intent_id"]');
          if (intent) intent.value = "";
          if (datesCombined) datesCombined.value = "";
          applyDateMins();
        }
      } catch (error) {
        try { if (window.MT_ANALYTICS) window.MT_ANALYTICS.formError(form, { error_type: "booking_submission", page_language: form.dataset.language || "en" }); } catch (_) {}
        showError(window.location.hostname === "staging.mindotours.com" && error.message ? error.message : labels.genericError);
        if (successEl) successEl.style.display = "none";
      } finally {
        submitting = false;
        setSubmitting(false);
        if (window.MT_TURNSTILE) { try { window.MT_TURNSTILE.reset(); } catch (_) {} }
      }
    });
  }

  document.addEventListener("DOMContentLoaded", function () {
    document.querySelectorAll("[data-carousel]").forEach(initCarousel);
    var form = document.getElementById("bookTourForm");
    if (form) initForm(form);
  });
})();
