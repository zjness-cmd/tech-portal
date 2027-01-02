// Public-facing endpoint — receives a lead from the tapbeercleaning.com
// contact/quote form (a DIFFERENT site/origin than this app), computes the
// same quote the in-app Quote Generator would, and emails it to the shop
// owner so they can follow up. Unlike every other api/*.js file in this
// project, this one is called by an anonymous website visitor, not by an
// already-authenticated TechPortal session — so it needs CORS handling and
// basic abuse resistance that the rest of api/ doesn't.
//
// Expected POST body (JSON). Three shapes share this one endpoint:
//   Quote request (tapbeercleaning.com's "Free Quote" form):
//     { name, email, phone, address, taps, notes, website }
//   General inquiry (tapbeercleaning.com's "Contact Us" form — no address/
//   taps to price a job from):
//     { name, email, phone, business, message, website }
//   Booking request (tapbeercleaning.com's "Book Service" date-picker form):
//     { kind: "booking", name, email, phone, address, bookingDate, bookingTime, notes, website }
//     bookingDate is "YYYY-MM-DD", bookingTime is 24h "HH:MM". Re-validated
//     server-side (minimum notice + not a blocked day) even though the form
//     already checks both client-side — a stale page load or a non-browser
//     POST could otherwise slip a same-week or blocked-day request through.
//     Never auto-added to the calendar — it's logged as a pending lead like
//     any other, for the shop owner to review and confirm from
//     QuoteGenerator.jsx's Website Leads list (see "📅 Confirm & Add to
//     Calendar" there).
// - name: always required.
// - email and/or phone: at least one always required (so there's a way to
//   follow up).
// - address + taps (a positive integer): when BOTH are present, this is
//   treated as a quote request and priced like the in-app Quote Generator.
//   When either is missing, no pricing is attempted — it's logged as a
//   general inquiry instead, with whatever notes/business/message came
//   with it. (A booking request's address is informational only — it's
//   never required to have taps alongside it to be accepted.)
// - website: honeypot field. Real visitors never fill it (it's hidden via
//   CSS on the form) — bots that blindly fill every field do. If present,
//   we return 200 (so the bot doesn't learn to try harder) but skip the
//   geocode/email work entirely.
//
// GET ?availability=1 — public, no body. Returns
//   { blockedDates: ["YYYY-MM-DD", ...], minNoticeDays }
// for the booking form's date picker to gray out/reject. "Blocked" means a
// day that already has an event matching UNAVAILABLE_TITLE_PATTERNS below
// (day off, the other-job shift patterns, vacation) on either calendar —
// deliberately NOT any day that simply already has beer-line jobs on it
// (most workdays do, per Dashboard.jsx's own NON_JOB_TITLE_PATTERNS split),
// since blocking those would make almost every workday unbookable. Reads
// the calendars using a standing refresh token (BOOKING_CALENDAR_REFRESH_TOKEN,
// a one-time OAuth grant kept separate from the interactive TechPortal
// login flow — see the README-style note above getBookingAccessToken)
// rather than the visitor's own credentials, since an anonymous website
// visitor has none.

// Only these origins get CORS headers back — otherwise a browser blocks the
// site's JS from reading the response. This does NOT stop a non-browser
// script from POSTing here directly (CORS never does), so it's paired with
// the honeypot above, not a substitute for it.
const ALLOWED_ORIGINS = [
  "https://tapbeercleaning.com",
  "https://www.tapbeercleaning.com",
  "http://localhost:3000",
  "http://localhost:8000",
];

// --- Booking availability (GET ?availability=1) ---
// Same two calendars useCalendarJobs.js reads jobs from — kept in sync by
// hand, same duplication precedent as the pricing rules below.
const PRIMARY_CAL = "primary";
const BEER_LINE_CAL = "f2nn520vkuublps8kegfbg45ts@group.calendar.google.com";
const MIN_NOTICE_DAYS = 7;
// How far ahead to report blocked dates for — just needs to comfortably
// cover whatever range the booking form's date picker lets someone jump to.
const AVAILABILITY_WINDOW_DAYS = 90;
// A day is "blocked" only when it has an event matching one of these —
// intentionally narrower than Dashboard.jsx's own NON_JOB_TITLE_PATTERNS
// (which also excludes "Hot tub maintenance", a personal task that doesn't
// take the whole day). Keep these two lists in sync by hand if the shift
// naming ever changes.
const UNAVAILABLE_TITLE_PATTERNS = [/^B Shift \d+$/i, /^C Shift \d+$/i, /^Vacation$/i];

function isUnavailableEvent(summary) {
  const title = (summary || "").trim();
  return UNAVAILABLE_TITLE_PATTERNS.some(p => p.test(title));
}

// Mints a fresh access token from the standing refresh token — a ONE-TIME
// OAuth grant the shop owner completes separately from their normal
// TechPortal login (that one only lives in the browser's httpOnly cookie,
// not reachable from a server-side cron-like call with no logged-in
// session behind it). See CLAUDE.md for how BOOKING_CALENDAR_REFRESH_TOKEN
// gets set up the first time.
async function getBookingAccessToken() {
  const refreshToken = process.env.BOOKING_CALENDAR_REFRESH_TOKEN;
  if (!refreshToken) throw new Error("BOOKING_CALENDAR_REFRESH_TOKEN not set in Vercel env vars.");
  const r = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      refresh_token: refreshToken,
      client_id: process.env.GOOGLE_CLIENT_ID,
      client_secret: process.env.GOOGLE_CLIENT_SECRET,
      grant_type: "refresh_token",
    }),
  });
  const data = await r.json();
  if (!r.ok || !data.access_token) throw new Error(data.error_description || data.error || "Could not refresh booking calendar access token");
  return data.access_token;
}

// Central-time calendar date ("YYYY-MM-DD") for "today" and for an event's
// start — en-CA gives that format directly from toLocaleDateString rather
// than needing to re-pad month/day by hand.
function centralDateStr(date) {
  return date.toLocaleDateString("en-CA", { timeZone: "America/Chicago" });
}

async function fetchBlockedDates(accessToken) {
  const now = new Date();
  const timeMin = now.toISOString();
  const timeMax = new Date(now.getTime() + AVAILABILITY_WINDOW_DAYS * 24 * 60 * 60 * 1000).toISOString();
  const blocked = new Set();
  await Promise.all([PRIMARY_CAL, BEER_LINE_CAL].map(async (calendarId) => {
    const params = new URLSearchParams({ timeMin, timeMax, singleEvents: "true", maxResults: "250", fields: "items(summary,start)" });
    const r = await fetch("https://www.googleapis.com/calendar/v3/calendars/" + encodeURIComponent(calendarId) + "/events?" + params, {
      headers: { Authorization: "Bearer " + accessToken },
    });
    if (!r.ok) return; // one calendar failing shouldn't block the whole availability check
    const data = await r.json();
    (data.items || []).forEach((event) => {
      if (!isUnavailableEvent(event.summary)) return;
      const raw = event.start?.dateTime || event.start?.date;
      if (!raw) return;
      blocked.add(centralDateStr(new Date(raw)));
    });
  }));
  return Array.from(blocked).sort();
}

function minBookableDateStr() {
  const d = new Date(Date.now() + MIN_NOTICE_DAYS * 24 * 60 * 60 * 1000);
  return centralDateStr(d);
}

// "2027-01-15" + "13:00" -> "Friday, January 15, 2027 at 1:00 PM" — built
// from the date/time parts directly (not `new Date("2027-01-15T13:00")`,
// which JS parses as UTC) so it always reads as the wall-clock time the
// visitor actually picked, regardless of what timezone this function runs in.
function formatBookingDateTime(dateStr, timeStr) {
  const [y, m, d] = dateStr.split("-").map(Number);
  const [h, min] = timeStr.split(":").map(Number);
  const local = new Date(y, m - 1, d, h, min);
  const dateLabel = local.toLocaleDateString("en-US", { weekday: "long", month: "long", day: "numeric", year: "numeric" });
  const timeLabel = local.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" });
  return dateLabel + " at " + timeLabel;
}

// --- Pricing rules — intentionally duplicated from QuoteGenerator.jsx ---
// QuoteGenerator.jsx is a browser ES module; this file runs as a Vercel
// serverless function and can't import it directly. If the pricing rules
// change, update both files.
//   1-10 taps  -> $15.00/tap
//   11-20 taps -> $12.50/tap
//   21+ taps   -> $10.00/tap (floor)
//   Tap subtotal has a $75 minimum (travel fee is added on top of that).
//   Travel: $10 per 10 miles of ROUND-TRIP driving distance from HOME_ZIP,
//   rounded up.
const HOME_ZIP = "55362";
const MIN_SERVICE_CHARGE = 75;

function tapRate(taps) {
  if (taps <= 10) return 15;
  if (taps <= 20) return 12.5;
  return 10;
}

function travelFee(oneWayMiles) {
  return Math.ceil((oneWayMiles * 2) / 10) * 10;
}

function calcMiles(lat1, lng1, lat2, lng2) {
  const R = 3958.8;
  const dLat = (lat2 - lat1) * Math.PI / 180;
  const dLng = (lng2 - lng1) * Math.PI / 180;
  const a = Math.sin(dLat / 2) * Math.sin(dLat / 2) + Math.cos(lat1 * Math.PI / 180) * Math.cos(lat2 * Math.PI / 180) * Math.sin(dLng / 2) * Math.sin(dLng / 2);
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function fmt(n) {
  return "$" + n.toFixed(2);
}

async function geocode(address, apiKey) {
  const url = "https://maps.googleapis.com/maps/api/geocode/json?" + new URLSearchParams({ address, key: apiKey });
  const r = await fetch(url);
  const data = await r.json();
  if (data.status !== "OK" || !data.results?.[0]) {
    throw new Error(data.status === "ZERO_RESULTS" ? "Couldn't find that address" : "Geocoding failed (" + data.status + ")");
  }
  return {
    lat: data.results[0].geometry.location.lat,
    lng: data.results[0].geometry.location.lng,
    formatted: data.results[0].formatted_address,
  };
}

// Real driving miles when the key allows Distance Matrix calls; falls back
// to straight-line if not (same fallback the in-app calculator uses when
// the Distance Matrix API is unavailable).
async function getDrivingMiles(home, dest, apiKey) {
  const straightLine = Math.round(calcMiles(home.lat, home.lng, dest.lat, dest.lng) * 10) / 10;
  try {
    const url = "https://maps.googleapis.com/maps/api/distancematrix/json?" + new URLSearchParams({
      origins: home.lat + "," + home.lng,
      destinations: dest.lat + "," + dest.lng,
      units: "imperial",
      key: apiKey,
    });
    const r = await fetch(url);
    const data = await r.json();
    const el = data?.rows?.[0]?.elements?.[0];
    if (data.status === "OK" && el?.status === "OK") {
      return { miles: Math.round((el.distance.value / 1609.344) * 10) / 10, estimated: false };
    }
  } catch {}
  return { miles: straightLine, estimated: true };
}

async function sendLeadEmail({ apiKey, to, from, lead, quote, draftReply, bookingInfo }) {
  const contactLine = [lead.email, lead.phone].filter(Boolean).join(" · ") || "No contact info given";
  const draftBlock = draftReply
    ? { html: `<p><strong>Suggested reply (edit before sending — also waiting for you in the Quote Generator's Website Leads):</strong><br>${escapeHtml(draftReply).replace(/\n/g, "<br>")}</p>`,
        text: "\n\nSuggested reply (edit before sending):\n" + draftReply }
    : { html: "", text: "" };

  let subject, html, text;
  if (bookingInfo) {
    // Never auto-confirmed — this only tells the shop owner a request came
    // in; it still needs reviewing/confirming in TechPortal like any lead.
    subject = "New booking request — " + lead.name + " (" + bookingInfo.dateTimeLabel + ")";
    html = `
      <h2>New booking request from the website</h2>
      <p><strong>${escapeHtml(lead.name)}</strong><br>${escapeHtml(contactLine)}${lead.address ? "<br>" + escapeHtml(lead.address) : ""}</p>
      <p><strong>Requested: ${escapeHtml(bookingInfo.dateTimeLabel)}</strong></p>
      ${quote ? `<p>${escapeHtml(quote.taps + " taps, " + fmt(quote.total))}</p>` : ""}
      ${lead.notes ? `<p><strong>Notes:</strong> ${escapeHtml(lead.notes)}</p>` : ""}
      <p><em>Not yet on your calendar — review and confirm it from TechPortal's Website Leads.</em></p>
      ${draftBlock.html}
    `;
    text = lead.name + "\n" + contactLine + (lead.address ? "\n" + lead.address : "") + "\n\n" +
      "Requested: " + bookingInfo.dateTimeLabel +
      (quote ? "\n" + quote.taps + " taps, " + fmt(quote.total) : "") +
      (lead.notes ? "\n\nNotes: " + lead.notes : "") +
      "\n\nNot yet on your calendar — review and confirm it from TechPortal's Website Leads." +
      draftBlock.text;
  } else if (quote) {
    subject = "New quote request — " + lead.name + " (" + quote.taps + " taps, " + fmt(quote.total) + ")";
    const tapLine = quote.minimumApplied
      ? "Minimum service charge = " + fmt(quote.tapSubtotal)
      : quote.taps + " taps @ " + fmt(quote.rate) + "/tap = " + fmt(quote.tapSubtotal);
    html = `
      <h2>New quote request from the website</h2>
      <p><strong>${escapeHtml(lead.name)}</strong><br>${escapeHtml(contactLine)}<br>${escapeHtml(quote.matchedAddress)}</p>
      <table cellpadding="4" style="border-collapse:collapse">
        <tr><td>${escapeHtml(tapLine)}</td></tr>
        <tr><td>Travel (${quote.roundTripMiles} mi round trip${quote.estimatedDistance ? ", estimated" : ""}) = ${fmt(quote.travel)}</td></tr>
        <tr><td><strong>Total: ${fmt(quote.total)}</strong></td></tr>
      </table>
      ${lead.notes ? `<p><strong>Notes:</strong> ${escapeHtml(lead.notes)}</p>` : ""}
      ${draftBlock.html}
    `;
    text = lead.name + "\n" + contactLine + "\n" + quote.matchedAddress + "\n\n" +
      tapLine + "\n" +
      "Travel (" + quote.roundTripMiles + " mi round trip" + (quote.estimatedDistance ? ", estimated" : "") + ") = " + fmt(quote.travel) + "\n" +
      "Total: " + fmt(quote.total) +
      (lead.notes ? "\n\nNotes: " + lead.notes : "") +
      draftBlock.text;
  } else {
    // General inquiry (e.g. the Contact Us form) — no address/taps to price
    // a job from, so just relay who reached out and what they said.
    subject = "New message from the website — " + lead.name;
    html = `
      <h2>New message from the website</h2>
      <p><strong>${escapeHtml(lead.name)}</strong><br>${escapeHtml(contactLine)}</p>
      ${lead.notes ? `<p>${escapeHtml(lead.notes).replace(/\n/g, "<br>")}</p>` : "<p><em>No message included.</em></p>"}
      ${draftBlock.html}
    `;
    text = lead.name + "\n" + contactLine + "\n\n" + (lead.notes || "No message included.") + draftBlock.text;
  }

  const r = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer " + apiKey },
    body: JSON.stringify({ from, to, subject, html, text }),
  });
  const data = await r.json();
  if (!r.ok) throw new Error(data.message || "Resend send failed");
  return data;
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

const { sendPushToAllSubscribers } = require("./_push");

// Drafts a customer-facing reply with Claude — NOT sent automatically. It's
// attached to the lead (Firebase + the notification email) so it's sitting
// ready in QuoteGenerator.jsx's reply box for the shop owner to read over,
// edit, and send themselves via the existing Text/Voice/Email buttons.
// Deliberately optional: if ANTHROPIC_API_KEY isn't set, or the call fails,
// this just returns null and the rest of the request proceeds normally —
// QuoteGenerator.jsx already falls back to its own template-based reply.
async function draftCustomerReply({ apiKey, lead, quote }) {
  if (!apiKey) return null;
  const system = [
    "You are drafting a short reply for Zach, owner of Ness Draft Beer Service",
    "(beer line cleaning and draft system service, Twin Cities metro, family-owned,",
    "40+ years experience). The draft is reviewed and sent by Zach himself — it is",
    "never sent automatically — so write it in his voice: direct, friendly,",
    "down-to-earth, not salesy or corporate.",
    "",
    "Hard rules:",
    "- Under 120 words.",
    "- Plain text only — no markdown, no bullet points, no headers.",
    "- Never invent specific availability, appointment times, discounts, or",
    "  policies you weren't given. If their question needs info you don't have,",
    "  say Zach will follow up or invite them to call/text instead of guessing.",
    "- If a computed quote is provided, state it plainly and accurately — don't",
    "  recompute or round it differently.",
    "- End by inviting them to call/text 612-293-9459 or reply with questions.",
    "- Sign off exactly as: – Zach, Ness Draft Beer Service",
  ].join("\n");

  let userContent;
  if (quote) {
    const tapLine = quote.minimumApplied
      ? "Minimum service charge = " + fmt(quote.tapSubtotal)
      : quote.taps + " taps @ " + fmt(quote.rate) + "/tap = " + fmt(quote.tapSubtotal);
    userContent = [
      "Customer name: " + lead.name,
      "They requested a quote via the website's Free Quote form for " + quote.taps + " taps at " + quote.matchedAddress + ".",
      "Computed quote (state these numbers exactly, don't recompute):",
      "  " + tapLine,
      "  Travel (" + quote.roundTripMiles + " mi round trip) = " + fmt(quote.travel),
      "  Total: " + fmt(quote.total),
      lead.notes ? "Additional notes from the customer: " + lead.notes : "",
      "",
      "Write the reply presenting this quote to them.",
    ].filter(Boolean).join("\n");
  } else {
    userContent = [
      "Customer name: " + lead.name,
      "They sent this message via the website's Contact Us form:",
      "\"" + (lead.notes || "(no message included)") + "\"",
      "",
      "Write a helpful reply that actually addresses what they asked, without",
      "inventing facts you don't have.",
    ].join("\n");
  }

  try {
    const r = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-api-key": apiKey,
        "anthropic-version": "2023-06-01",
      },
      body: JSON.stringify({
        model: "claude-haiku-4-5-20251001",
        max_tokens: 400,
        system,
        messages: [{ role: "user", content: userContent }],
      }),
    });
    if (!r.ok) {
      console.error("[quote-lead] Anthropic API error:", r.status, await r.text().catch(() => ""));
      return null;
    }
    const data = await r.json();
    const text = data?.content?.[0]?.text?.trim();
    return text || null;
  } catch (e) {
    console.error("[quote-lead] draftCustomerReply failed:", e.message);
    return null;
  }
}

export default async function handler(req, res) {
  const origin = req.headers.origin;
  if (ALLOWED_ORIGINS.includes(origin)) {
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type");
  }
  if (req.method === "OPTIONS") return res.status(204).end();

  if (req.method === "GET") {
    if (req.query?.availability !== "1") return res.status(400).json({ error: "Unknown GET request" });
    try {
      const accessToken = await getBookingAccessToken();
      const blockedDates = await fetchBlockedDates(accessToken);
      return res.status(200).json({ blockedDates, minNoticeDays: MIN_NOTICE_DAYS });
    } catch (e) {
      return res.status(500).json({ error: e.message });
    }
  }

  if (req.method !== "POST") return res.status(405).json({ error: "Method not allowed" });

  let body = req.body;
  if (typeof body === "string") {
    try { body = JSON.parse(body); } catch { body = {}; }
  }
  const { name, email, phone, address, business, message, website, kind, bookingDate, bookingTime } = body || {};
  const taps = parseInt(body?.taps);
  // "notes" is the quote form's field name for this; "message" is the
  // Contact Us form's. A business name (Contact Us only) gets folded in
  // ahead of whichever of those is present.
  const notes = [business ? "Business: " + business : null, body?.notes || message || null].filter(Boolean).join(" | ") || null;

  // Honeypot tripped — pretend success, do nothing.
  if (website) return res.status(200).json({ ok: true });

  if (!name) return res.status(400).json({ error: "Missing name" });
  if (!email && !phone) return res.status(400).json({ error: "Provide an email or phone number" });

  const isBookingRequest = kind === "booking";
  if (isBookingRequest) {
    if (!bookingDate || !/^\d{4}-\d{2}-\d{2}$/.test(bookingDate)) return res.status(400).json({ error: "Missing or invalid booking date" });
    if (!bookingTime || !/^\d{2}:\d{2}$/.test(bookingTime)) return res.status(400).json({ error: "Missing or invalid booking time" });
    if (bookingTime < "13:00") return res.status(400).json({ error: "Earliest bookable time is 1:00 PM" });
    if (bookingDate < minBookableDateStr()) return res.status(400).json({ error: "Please pick a date at least " + MIN_NOTICE_DAYS + " days out" });
  }
  // A quote needs BOTH an address and a tap count to price — anything short
  // of that (the Contact Us form has neither, and a booking request's
  // address is informational-only) is logged without a priced quote.
  const isQuoteRequest = !!address && !!taps && taps >= 1;

  const geocodeKey = process.env.GOOGLE_GEOCODE_KEY;
  // Email notification is optional — once Firebase + push are both working
  // (the Website Leads list + the phone push notification cover the same
  // "new lead came in" job), QUOTE_LEAD_EMAIL_TO can simply be unset in
  // Vercel to stop the email side without touching any code. RESEND_API_KEY
  // is left alone either way in case it's wanted back later.
  const resendKey = process.env.RESEND_API_KEY;
  const toEmail = process.env.QUOTE_LEAD_EMAIL_TO;
  // Pushing the lead into Firebase (so it shows up in QuoteGenerator.jsx's
  // "Website Leads" list, and so the push-notification subscriber list is
  // reachable) is optional in principle, but with email now also optional,
  // at least one of the two needs to be configured or a lead would vanish
  // with no record at all — see the check below.
  const firebaseDbUrl = process.env.VITE_FIREBASE_DB_URL;
  const firebaseSecret = process.env.FIREBASE_DB_SECRET;
  // Optional, same pattern as Firebase above — AI-drafted replies are a nice-
  // to-have on top of the core notify-the-owner flow, not a requirement for
  // this endpoint to work.
  const anthropicKey = process.env.ANTHROPIC_API_KEY;
  if (isQuoteRequest && !geocodeKey) return res.status(500).json({ error: "GOOGLE_GEOCODE_KEY not set in Vercel env vars." });
  const emailConfigured = !!(resendKey && toEmail);
  const firebaseConfigured = !!(firebaseDbUrl && firebaseSecret);
  if (!emailConfigured && !firebaseConfigured) {
    return res.status(500).json({ error: "Need either RESEND_API_KEY+QUOTE_LEAD_EMAIL_TO or VITE_FIREBASE_DB_URL+FIREBASE_DB_SECRET set — otherwise a lead has nowhere to go." });
  }

  try {
    // Re-check availability server-side — the form already checked this
    // client-side against the same GET endpoint, but a stale page load or a
    // non-browser POST could otherwise slip a now-blocked day through. A
    // failure to even RUN the check (missing refresh token, a transient
    // Calendar API error) doesn't reject the booking — it still lands as a
    // pending lead for manual review either way, so erring open here just
    // means the review step (rather than this check) catches a real
    // conflict, instead of the booking form going down over it.
    if (isBookingRequest) {
      try {
        const accessToken = await getBookingAccessToken();
        const blockedDates = await fetchBlockedDates(accessToken);
        if (blockedDates.includes(bookingDate)) {
          return res.status(409).json({ error: "Sorry, that day is no longer available — please pick another." });
        }
      } catch (e) {
        console.error("[quote-lead] booking availability re-check failed (accepting anyway):", e.message);
      }
    }

    let quote = null;
    if (isQuoteRequest) {
      const [home, dest] = await Promise.all([geocode(HOME_ZIP, geocodeKey), geocode(address, geocodeKey)]);
      const { miles, estimated } = await getDrivingMiles(home, dest, geocodeKey);
      const roundTripMiles = Math.round(miles * 2 * 10) / 10;
      const rate = tapRate(taps);
      const rawTapSubtotal = Math.round(taps * rate * 100) / 100;
      const minimumApplied = rawTapSubtotal < MIN_SERVICE_CHARGE;
      const tapSubtotal = minimumApplied ? MIN_SERVICE_CHARGE : rawTapSubtotal;
      const travel = travelFee(miles);
      const total = Math.round((tapSubtotal + travel) * 100) / 100;
      quote = { taps, rate, tapSubtotal, minimumApplied, miles, roundTripMiles, estimatedDistance: estimated, travel, total, matchedAddress: dest.formatted };
    }

    const draftReply = await draftCustomerReply({ apiKey: anthropicKey, lead: { name, notes }, quote });

    if (emailConfigured) {
      await sendLeadEmail({
        apiKey: resendKey,
        to: toEmail,
        from: process.env.QUOTE_LEAD_EMAIL_FROM || "TechPortal Quotes <onboarding@resend.dev>",
        lead: { name, email, phone, notes, address: isBookingRequest ? address : null },
        quote,
        draftReply,
        bookingInfo: isBookingRequest ? { dateTimeLabel: formatBookingDateTime(bookingDate, bookingTime) } : null,
      });
    }

    if (firebaseDbUrl && firebaseSecret) {
      try {
        await fetch(firebaseDbUrl + "/quoteLeads.json?auth=" + firebaseSecret, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            name, email: email || null, phone: phone || null, address: address || null, notes: notes || null, quote, draftReply: draftReply || null,
            kind: isBookingRequest ? "booking" : null,
            bookingDate: isBookingRequest ? bookingDate : null,
            bookingTime: isBookingRequest ? bookingTime : null,
            source: isBookingRequest ? "booking_form" : isQuoteRequest ? "quote_form" : "contact_form",
            receivedAt: Date.now(),
          }),
        });
      } catch (e) {
        // Don't fail the whole request over this — the email already went
        // out, which is the part the shop owner actually needs to not miss.
        console.error("[quote-lead] Firebase push failed:", e.message);
      }
    }

    // Phone push notification — same "nice-to-have, never fail the request
    // over it" treatment as the Firebase push above. Awaited (not fired and
    // forgotten) because Vercel can freeze/kill this function the instant
    // the response below is sent, which would cut an in-flight push short.
    try {
      await sendPushToAllSubscribers({
        title: isBookingRequest ? "New booking request — " + name : isQuoteRequest ? "New quote request — " + name : "New message — " + name,
        body: isBookingRequest ? "Requested " + formatBookingDateTime(bookingDate, bookingTime) : isQuoteRequest ? quote.taps + " taps · " + fmt(quote.total) : (notes || "Tap to open TechPortal"),
        tag: "website-lead",
      });
    } catch (e) {
      console.error("[quote-lead] push notify failed:", e.message);
    }

    res.status(200).json({ ok: true, quote });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
}
