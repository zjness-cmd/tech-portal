import React, { useState, useEffect } from "react";
import { INVOICE_BUSINESS, INVOICE_SQUARE_PAY_URL } from "./Dashboard";

const TEMPLATE_ID = "1mk7ZUarysG0TTAYHlmJAfCjNXAXTWTzq-b6vtewW95c";
// Sampled from the navy in the "NESS DRAFT BEER SERVICE" logo wordmark on
// the invoice template (A1:C2) — used to recolor the checks-payable bar,
// the pay button, and the Total amount so they match the brand mark.
const INVOICE_NAVY = { red: 0.09, green: 0.14, blue: 0.24 };

const PDF_EXPORT_PARAMS = "format=pdf&size=letter&portrait=true&fitw=true&sheetnames=false&printtitle=false&pagenumbers=false&gridlines=false&fzr=false";

// Base64url of a UTF-8 string (Gmail API "raw" format, and RFC 2047
// headers) — duplicated from QuoteGenerator.jsx's own copy rather than
// shared, same reasoning as the pricing-math duplication documented in
// CLAUDE.md: small enough that a shared module isn't worth it.
function b64utf8(str, url) {
  const bytes = new TextEncoder().encode(str);
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  const b64 = btoa(bin);
  return url ? b64.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "") : b64;
}

// Plain (non-urlsafe) base64 of raw binary data, for the PDF attachment
// part itself — the outer "raw" field is what needs the urlsafe encoding.
function arrayBufferToBase64(buffer) {
  const bytes = new Uint8Array(buffer);
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin);
}

export default function InvoiceModal({ job, accessToken, onClose, onInvoiceCreated, onPaymentStatusSaved, onEmailSaved }) {
  const checkInTime = job.checkInTime || null;
  const checkOutTime = job.checkOutTime || null;
  // The job-card "💰 Invoice" quick-button (as opposed to the slower path
  // via the job detail view) sets job.quickInvoice — skip straight past
  // the Square-vs-Sheets choice to the Sheets details screen, and pre-fill
  // taps from the tap count already tracked on the card (job.presetTaps),
  // since re-typing a number this app already knows was most of the
  // friction being removed here. Price-per-tap is deliberately NOT
  // guessed/pre-filled — this app has no reliable per-client rate (a
  // negotiated rate can differ from list pricing), so that one field
  // still needs a quick manual entry rather than risking an invoice for
  // the wrong amount. job.presetPricePerTap is the one exception: it's set
  // only when creating an invoice from an existing Unpaid Accounts entry
  // (job.presetTaps is forced to 1 alongside it), where the "price" isn't
  // guessed either — it's the exact amount the tech already entered for
  // this specific job, just reused instead of re-typed.
  const [step, setStep] = useState(job.quickInvoice ? "details" : "type");
  const [invoiceType, setInvoiceType] = useState(job.quickInvoice ? "sheets" : null);
  const [taps, setTaps] = useState(job.presetTaps != null ? String(job.presetTaps) : "");
  const [pricePerTap, setPricePerTap] = useState(job.presetPricePerTap != null ? String(job.presetPricePerTap) : "");
  const [clientName, setClientName] = useState(job.title || "");
  const [searchQuery, setSearchQuery] = useState(job.title || "");
  const [searchResults, setSearchResults] = useState([]);
  const [selectedCustomer, setSelectedCustomer] = useState(null);
  const [searching, setSearching] = useState(false);
  const [sending, setSending] = useState(false);
  const [downloading, setDownloading] = useState(false);
  const [done, setDone] = useState(null);
  const [sheetUrl, setSheetUrl] = useState(null);
  const [newSheetId, setNewSheetId] = useState(null);
  const [error, setError] = useState(null);
  const [paymentStatus, setPaymentStatus] = useState(null);
  const [savingStatus, setSavingStatus] = useState(false);
  const [statusSaved, setStatusSaved] = useState(false);
  // In-app email prompt rather than window.prompt() — see the payAmountPrompt
  // comment in Dashboard.jsx: prompt() silently no-ops on some installed/
  // standalone PWA Android builds instead of showing a dialog.
  const [emailPromptOpen, setEmailPromptOpen] = useState(false);
  // Pre-filled from job.presetEmail when a prior invoice email send for
  // this client was saved to the "Client Websites" sheet tab — same
  // "don't re-type what we already know" reasoning as presetTaps above,
  // and safe to auto-fill since it's never guessed, only ever an address
  // that was actually used for a prior successful send.
  const [emailInput, setEmailInput] = useState(job.presetEmail || "");
  // "" | "sending" | "sent" | "needs-permission" | "error:<message>" — same
  // state-machine shape as QuoteGenerator.jsx's emailStatus, for the same
  // "send straight from Gmail, with a mailto: fallback" flow.
  const [emailStatus, setEmailStatus] = useState("");
  const [contactQuery, setContactQuery] = useState("");
  const [contactResults, setContactResults] = useState([]);
  // "idle" | "searching" | "ok" | "empty" | "needs-permission" | "error" —
  // surfaced in the UI so a failed/empty search is visibly different from
  // one that just hasn't run yet (this was previously silent, which made a
  // missing contacts.readonly grant look identical to "no results").
  const [contactStatus, setContactStatus] = useState("idle");
  // Raw reason text from Google's error response (e.g. "People API has not
  // been used in project ... before or it is disabled" vs. an actual scope/
  // consent problem) — shown alongside the generic status message so a
  // mis-diagnosis (the fix really being "enable the People API in Cloud
  // Console", not "sign out and back in") doesn't look identical to one
  // that needed the sign-out/in step the message suggests.
  const [contactErrorDetail, setContactErrorDetail] = useState("");
  const contactsWarmedRef = React.useRef(false);
  const contactSearchTimerRef = React.useRef(null);
  // Bumped on every keystroke so a slow, now-stale fetch can't overwrite the
  // results of a newer one that came back first (e.g. typing "smit" then
  // "smith" fast enough that the "smit" request lands after "smith"'s).
  const contactSearchSeqRef = React.useRef(0);

  // The People API's searchContacts endpoint only searches a locally-warmed
  // cache on Google's side — it needs at least one connections.list call
  // before it reliably returns results, otherwise searches on a "cold"
  // account come back empty even for real contacts. Fire that warm-up once
  // as soon as the modal opens, so it's long done by the time the tech
  // reaches the email step further down the flow.
  useEffect(() => {
    if (contactsWarmedRef.current || !accessToken) return;
    contactsWarmedRef.current = true;
    fetch("https://people.googleapis.com/v1/people/me/connections?pageSize=1&personFields=emailAddresses", {
      headers: { Authorization: "Bearer " + accessToken },
    }).catch(() => {});
    // Same cold-cache gotcha applies to "Other contacts" — people the
    // Gmail account has exchanged mail with but never explicitly saved —
    // which otherContacts:search draws on below to match what Gmail's own
    // compose-box autocomplete would suggest, not just the much smaller
    // saved-Contacts list.
    fetch("https://people.googleapis.com/v1/otherContacts?pageSize=1&readMask=emailAddresses", {
      headers: { Authorization: "Bearer " + accessToken },
    }).catch(() => {});
  }, [accessToken]);

  useEffect(() => () => clearTimeout(contactSearchTimerRef.current), []);

  // Shared by both contact sources below — returns a uniform shape so the
  // two can run in parallel and get merged regardless of which one (if
  // either) actually failed.
  const fetchContactSource = async (url) => {
    try {
      const res = await fetch(url, { headers: { Authorization: "Bearer " + accessToken } });
      if (!res.ok) {
        let detail = "";
        try { const errData = await res.json(); detail = errData?.error?.message || ""; } catch {}
        return { ok: false, status: res.status, detail };
      }
      const data = await res.json();
      const people = (data.results || []).map(r => r.person).filter(p => p && p.emailAddresses && p.emailAddresses.length);
      return { ok: true, people };
    } catch (e) {
      return { ok: false, status: 0, detail: e.message || "" };
    }
  };

  const searchGoogleContacts = async (query) => {
    const q = query.trim();
    const seq = ++contactSearchSeqRef.current;
    if (!q) { setContactResults([]); setContactStatus("idle"); return; }
    setContactStatus("searching");
    const encoded = encodeURIComponent(q);
    const [saved, other] = await Promise.all([
      fetchContactSource("https://people.googleapis.com/v1/people:searchContacts?query=" + encoded + "&readMask=names,emailAddresses&pageSize=5"),
      fetchContactSource("https://people.googleapis.com/v1/otherContacts:search?query=" + encoded + "&readMask=names,emailAddresses&pageSize=5"),
    ]);
    if (seq !== contactSearchSeqRef.current) return; // a newer keystroke already superseded this search

    // Only surface an error if BOTH sources failed — e.g. the saved-
    // Contacts search still works fine even before contacts.other.readonly
    // has been granted, so that half failing shouldn't blank out results
    // the other half found.
    if (!saved.ok && !other.ok) {
      const detail = saved.detail || other.detail || "";
      setContactResults([]);
      setContactErrorDetail(detail);
      if (saved.status === 401 || saved.status === 403 || other.status === 401 || other.status === 403) {
        setContactStatus(/has not been used|disabled|SERVICE_DISABLED/i.test(detail) ? "api-disabled" : "needs-permission");
      } else {
        setContactStatus("error");
      }
      return;
    }

    // Merge + dedupe by email address — a "saved Contact" entry wins over
    // an "other contact" one for the same address (more likely to carry a
    // real display name), and this also cleans up the all-too-common case
    // of several unmerged duplicate Contacts sharing the same name/email.
    const seenAddrs = new Set();
    const merged = [];
    [...(saved.people || []), ...(other.people || [])].forEach((p) => {
      const addr = (p.emailAddresses[0].value || "").toLowerCase();
      if (!addr || seenAddrs.has(addr)) return;
      seenAddrs.add(addr);
      merged.push(p);
    });
    setContactResults(merged.slice(0, 8));
    setContactErrorDetail("");
    setContactStatus(merged.length ? "ok" : "empty");
  };

  // Debounced live search — fires ~250ms after typing pauses instead of on
  // every keystroke, so a quick burst of typing doesn't hammer the People
  // API with a request per character.
  const onContactQueryChange = (value) => {
    setContactQuery(value);
    clearTimeout(contactSearchTimerRef.current);
    if (!value.trim()) { setContactResults([]); setContactStatus("idle"); setContactErrorDetail(""); return; }
    contactSearchTimerRef.current = setTimeout(() => searchGoogleContacts(value), 250);
  };

  const total = taps && pricePerTap ? (parseFloat(taps) * parseFloat(pricePerTap)).toFixed(2) : null;
  // Every date-derived field on the invoice (header, invoice #, the date
  // cell, the PDF filename) should reflect the day the job was actually
  // serviced, not whenever the invoice happens to get created — invoicing
  // a few days after the visit shouldn't make the invoice look like it was
  // for today. job.startRaw carries the job's real calendar date wherever
  // one exists (a normal job-card invoice); the Unpaid-Accounts synthetic
  // job (handleCreateInvoiceFromAccount) sets it to that AR entry's
  // dateAdded as the closest available stand-in. Only a genuinely
  // date-less job (shouldn't happen in practice) falls back to today.
  const invoiceDate = (() => {
    if (job.startRaw) {
      const d = new Date(job.startRaw);
      if (!isNaN(d)) return d;
    }
    return new Date();
  })();
  const now = invoiceDate;
  const monthName = now.toLocaleDateString("en-US", { month: "long" });
  const invoiceNumber = (now.getMonth() + 1).toString().padStart(2, "0") + now.getDate().toString().padStart(2, "0") + now.getFullYear();
  const dateStr = (now.getMonth() + 1).toString().padStart(2, "0") + "/" + now.getDate().toString().padStart(2, "0") + "/" + now.getFullYear().toString().slice(-2);
  const description = monthName + " Beer line cleaning";
  const quantityStr = taps + " taps @ $" + pricePerTap + "/tap";

  // Both Square calls below go through api/square-customers.js and
  // api/square-send-invoice.js rather than connect.squareup.com directly.
  // Square's Connect REST API doesn't send CORS headers for browser
  // origins, so a direct client-side fetch (the old design here, via
  // api/invoice.js handing back a raw token) is always blocked by the
  // browser regardless of how correct the token is — that's why searches
  // always failed with "Could not search Square customers." Proxying
  // server-to-server through Vercel's own serverless functions has no
  // CORS issue, and as a bonus the Square token itself never has to reach
  // the browser anymore.
  const searchSquareCustomers = async (query) => {
    if (!query || query.length < 2) return;
    setSearching(true);
    setError(null);
    try {
      const res = await fetch("/api/square-customers?q=" + encodeURIComponent(query));
      const data = await res.json();
      if (data.error) { setError(data.error); setSearchResults([]); }
      else setSearchResults((data.customers || []).slice(0, 5));
    } catch (e) { setError("Could not search Square customers."); }
    setSearching(false);
  };

  const sendSquareInvoice = async () => {
    if (!selectedCustomer || !total) return;
    setSending(true);
    setError(null);
    try {
      const res = await fetch("/api/square-send-invoice", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          customerId: selectedCustomer.id,
          description,
          amount: parseFloat(total),
          title: "Beer Line Cleaning",
          jobTitle: job.title,
          invoiceNumber: "INV-" + invoiceNumber,
        }),
      });
      const data = await res.json();
      if (data.error) throw new Error(data.error);

      // Notify Dashboard so the View Invoice button lights up
      const invoiceUrl = data.publicUrl || "https://squareup.com/dashboard/invoices";
      if (onInvoiceCreated) onInvoiceCreated(job.id, invoiceUrl);

      setDone("Square invoice sent to " + (selectedCustomer.email_address || selectedCustomer.company_name || "customer") + "!");
    } catch (e) { setError(e.message || "Failed to send invoice."); }
    setSending(false);
  };

  const createSheetsInvoice = async () => {
    if (!total || !clientName) return;
    setSending(true);
    setError(null);
    try {
      const invoiceTitle = monthName + " " + now.getFullYear() + " " + clientName + " Beer Line Cleaning Invoice";

      const copyRes = await fetch("https://www.googleapis.com/drive/v3/files/" + TEMPLATE_ID + "/copy?supportsAllDrives=true", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: "Bearer " + accessToken },
        body: JSON.stringify({ name: invoiceTitle })
      });
      const copyData = await copyRes.json();
      if (!copyData.id) throw new Error("Could not copy template. Make sure the template is shared.");
      const createdSheetId = copyData.id;

      // Formatting requests below (mergeCells/repeatCell/etc) need the
      // numeric sheetId of the tab, not the spreadsheet file id — fetch it
      // rather than assuming 0, in case the template's first tab ever
      // changes.
      const metaRes = await fetch("https://sheets.googleapis.com/v4/spreadsheets/" + createdSheetId + "?fields=sheets.properties", {
        headers: { Authorization: "Bearer " + accessToken }
      });
      const metaData = await metaRes.json();
      const sheetId = metaData.sheets?.[0]?.properties?.sheetId ?? 0;

      const serviceTimeStr = checkInTime && checkOutTime
        ? "Service time: " + checkInTime + " – " + checkOutTime
        : checkInTime
          ? "Check-in: " + checkInTime
          : "";

      const values = [
        { range: "F4", values: [[dateStr]] },
        { range: "F5", values: [[invoiceNumber]] },
        { range: "F6", values: [[clientName]] },
        { range: "B16", values: [[quantityStr]] },
        { range: "C16", values: [[description]] },
        { range: "E16", values: [["$" + total]] },
        { range: "E20", values: [["=SUM(E16:E19)"]] },
        // Under the item description, not Quantity — same column the
        // description itself lives in one row up.
        ...(serviceTimeStr ? [{ range: "C17", values: [[serviceTimeStr]] }] : []),
        { range: "B22", values: [["Thanks for your business!"]] },
      ];

      await fetch("https://sheets.googleapis.com/v4/spreadsheets/" + createdSheetId + "/values:batchUpdate", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: "Bearer " + accessToken },
        body: JSON.stringify({ valueInputOption: "USER_ENTERED", data: values })
      });

      // Two-line pay-button text, styled as separate runs so line 2 (the
      // reference note) can be smaller than the "PAY BILL ONLINE" line —
      // a single userEnteredFormat.textFormat can't vary size within one
      // cell, but textFormatRuns can. Both runs carry the same real
      // textFormat.link.uri (not =HYPERLINK(), which doesn't survive the
      // .../export?format=pdf endpoint used in downloadAsPdf).
      const payLine1 = "💳  PAY BILL ONLINE";
      const payLine2 = "(ref #" + invoiceNumber + ")";
      const payButtonText = payLine1 + "\n" + payLine2;
      const payLinkFormat = { link: { uri: INVOICE_SQUARE_PAY_URL }, foregroundColor: { red: 1, green: 1, blue: 1 } };

      await fetch("https://sheets.googleapis.com/v4/spreadsheets/" + createdSheetId + ":batchUpdate", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: "Bearer " + accessToken },
        body: JSON.stringify({
          requests: [
            // Pay button — merged into the Total row (B20:C20), left of
            // the Total label (D20) and amount (E20), instead of its own
            // row, styled as a navy button with a real embedded link.
            {
              mergeCells: {
                range: { sheetId, startRowIndex: 19, endRowIndex: 20, startColumnIndex: 1, endColumnIndex: 3 },
                mergeType: "MERGE_ALL"
              }
            },
            {
              repeatCell: {
                range: { sheetId, startRowIndex: 19, endRowIndex: 20, startColumnIndex: 1, endColumnIndex: 3 },
                cell: {
                  userEnteredFormat: {
                    backgroundColor: INVOICE_NAVY,
                    horizontalAlignment: "CENTER",
                    verticalAlignment: "MIDDLE",
                    wrapStrategy: "WRAP"
                  }
                },
                fields: "userEnteredFormat(backgroundColor,horizontalAlignment,verticalAlignment,wrapStrategy)"
              }
            },
            // Separate field mask from repeatCell above (textFormatRuns vs.
            // userEnteredFormat), so there's no ordering dependency between
            // the two — neither overwrites the other's fields.
            {
              updateCells: {
                range: { sheetId, startRowIndex: 19, endRowIndex: 20, startColumnIndex: 1, endColumnIndex: 2 },
                rows: [{
                  values: [{
                    userEnteredValue: { stringValue: payButtonText },
                    textFormatRuns: [
                      { startIndex: 0, format: { ...payLinkFormat, bold: true, fontSize: 13 } },
                      { startIndex: payLine1.length + 1, format: { ...payLinkFormat, bold: false, fontSize: 9 } }
                    ]
                  }]
                }],
                fields: "userEnteredValue,textFormatRuns"
              }
            },
            {
              updateDimensionProperties: {
                range: { sheetId, dimension: "ROWS", startIndex: 19, endIndex: 20 },
                properties: { pixelSize: 42 },
                fields: "pixelSize"
              }
            },
            // Recolor "MAKE CHECKS PAYABLE TO" bar from black to navy —
            // same bold white text as before, just the background changed.
            {
              repeatCell: {
                range: { sheetId, startRowIndex: 8, endRowIndex: 9, startColumnIndex: 1, endColumnIndex: 6 },
                cell: {
                  userEnteredFormat: {
                    backgroundColor: INVOICE_NAVY,
                    textFormat: { bold: true, fontSize: 10, foregroundColor: { red: 1, green: 1, blue: 1 } }
                  }
                },
                fields: "userEnteredFormat(backgroundColor,textFormat)"
              }
            },
            // Emphasize the Total amount so it stands out from the
            // line-item rows above it. Only touches textFormat, so the
            // cell's existing background is untouched.
            {
              repeatCell: {
                range: { sheetId, startRowIndex: 19, endRowIndex: 20, startColumnIndex: 4, endColumnIndex: 5 },
                cell: { userEnteredFormat: { textFormat: { bold: true, fontSize: 16, foregroundColor: INVOICE_NAVY } } },
                fields: "userEnteredFormat.textFormat"
              }
            },
            // Thin outer border around the Quantity/Description/Amount
            // table (rows 15-20) — outer edges only, so it doesn't touch
            // the existing per-cell gridlines inside the table.
            {
              updateBorders: {
                range: { sheetId, startRowIndex: 14, endRowIndex: 20, startColumnIndex: 1, endColumnIndex: 6 },
                top: { style: "SOLID", width: 1, color: { red: 0, green: 0, blue: 0 } },
                bottom: { style: "SOLID", width: 1, color: { red: 0, green: 0, blue: 0 } },
                left: { style: "SOLID", width: 1, color: { red: 0, green: 0, blue: 0 } },
                right: { style: "SOLID", width: 1, color: { red: 0, green: 0, blue: 0 } }
              }
            },
            // Footer note, two rows below Total (row 22).
            {
              repeatCell: {
                range: { sheetId, startRowIndex: 21, endRowIndex: 22, startColumnIndex: 1, endColumnIndex: 2 },
                cell: { userEnteredFormat: { textFormat: { italic: true, fontSize: 10, foregroundColor: { red: 0.5, green: 0.5, blue: 0.5 } } } },
                fields: "userEnteredFormat.textFormat"
              }
            }
          ]
        })
      });

      const createdUrl = "https://docs.google.com/spreadsheets/d/" + createdSheetId + "/edit";
      setNewSheetId(createdSheetId);
      setSheetUrl(createdUrl);
      setDone("Invoice created!");

      // Notify Dashboard so the View Invoice button lights up
      if (onInvoiceCreated) onInvoiceCreated(job.id, createdUrl);
    } catch (e) { setError(e.message || "Failed to create invoice."); }
    setSending(false);
  };

  // Payment status is no longer written directly by this component — it's
  // handed off to Dashboard via onPaymentStatusSaved. Dashboard owns the
  // single "Accounts Receivable" tab (ID, Name, Amount, Date Added, Paid)
  // used by the Unpaid Accounts page; this component writing its own rows
  // there previously used a different column layout (Date, Client, Amount,
  // Invoice #, Status) that silently corrupted reads from that page — e.g.
  // "$150.00" isn't parseable the same way "150" is, and an invoice marked
  // Paid here would still show up as unpaid there. One writer, one schema.
  const savePaymentStatus = (status) => {
    setPaymentStatus(status);
    setSavingStatus(true);
    try {
      if (onPaymentStatusSaved) {
        onPaymentStatusSaved(status, {
          clientName,
          amount: total ? parseFloat(total) : null,
          invoiceNumber,
          checkInTime,
        });
      }
      setStatusSaved(true);
    } catch (e) {
      setError("Could not save payment status: " + e.message);
    }
    setSavingStatus(false);
  };

  // Shared by downloadAsPdf and sendInvoiceEmail — exports the created
  // Sheet as a PDF blob. The 3s wait gives Sheets a moment to actually
  // apply the formatting/values batch-updated above before exporting;
  // exporting immediately after creation can catch it mid-render and
  // produce a PDF missing the pay-button styling or even some values.
  const fetchInvoicePdfBlob = async () => {
    await new Promise((r) => setTimeout(r, 3000));
    const pdfUrl = "https://docs.google.com/spreadsheets/d/" + newSheetId + "/export?" + PDF_EXPORT_PARAMS;
    const res = await fetch(pdfUrl, { headers: { Authorization: "Bearer " + accessToken } });
    if (!res.ok) throw new Error("Could not export PDF");
    return res.blob();
  };

  const invoicePdfFilename = () => monthName + " " + now.getFullYear() + " " + clientName + " Invoice.pdf";

  // Mailto fallback (no PDF attachment — mailto: can't carry one) for when
  // sending straight from Gmail fails, same recovery pattern as
  // QuoteGenerator.jsx's "Open in mail app instead".
  const openMailtoFallback = (email) => {
    const amountStr = "$" + total;
    const subject = "Invoice from " + INVOICE_BUSINESS.name;
    const body = [
      "Hi " + clientName + ",",
      "",
      "Here's your invoice for beer line cleaning service.",
      "",
      "Invoice: " + sheetUrl,
      "Amount due: " + amountStr,
      "",
      "Pay online by card:",
      INVOICE_SQUARE_PAY_URL,
      "(enter invoice #" + invoiceNumber + " when prompted so it's matched to this invoice)",
      "",
      "Or mail a check to:",
      INVOICE_BUSINESS.name,
      INVOICE_BUSINESS.addr1,
      INVOICE_BUSINESS.addr2,
      "(please write invoice #" + invoiceNumber + " on the memo line)",
      "",
      "Thanks for your business!",
      INVOICE_BUSINESS.name,
      INVOICE_BUSINESS.phone,
    ].join("\n");
    window.location.href = "mailto:" + encodeURIComponent(email) + "?subject=" + encodeURIComponent(subject) + "&body=" + encodeURIComponent(body);
  };

  // Sends the invoice PDF as a real attachment from the signed-in Gmail
  // account — the same gmail.send scope already granted for the Quote
  // Generator's email button covers this too, attachments aren't a
  // separate permission. Falls back to the mailto: link (sheet URL only,
  // no attachment) on anything that looks like a missing-scope/permission
  // error.
  const sendInvoiceEmail = async () => {
    const email = emailInput.trim();
    if (!email || !email.includes("@")) { setError("Enter a valid email address."); return; }
    setError(null);
    setEmailStatus("sending");
    try {
      const blob = await fetchInvoicePdfBlob();
      const pdfBase64 = arrayBufferToBase64(await blob.arrayBuffer());
      const pdfFilename = invoicePdfFilename();

      const subject = "Invoice from " + INVOICE_BUSINESS.name;
      const bodyText = [
        "Hi " + clientName + ",",
        "",
        "Here's your invoice for beer line cleaning service — see the attached PDF.",
        "",
        "Amount due: $" + total,
        "",
        "Pay online by card:",
        INVOICE_SQUARE_PAY_URL,
        "(enter invoice #" + invoiceNumber + " when prompted so it's matched to this invoice)",
        "",
        "Or mail a check to:",
        INVOICE_BUSINESS.name,
        INVOICE_BUSINESS.addr1,
        INVOICE_BUSINESS.addr2,
        "(please write invoice #" + invoiceNumber + " on the memo line)",
        "",
        "Thanks for your business!",
        INVOICE_BUSINESS.name,
        INVOICE_BUSINESS.phone,
      ].join("\n");

      const boundary = "techportal_invoice_" + Date.now();
      const mime = [
        // Only takes effect once info@tapbeercleaning.com is added and
        // verified as a "Send mail as" alias under the signed-in Gmail
        // account's own Settings → Accounts and Import — the Gmail API
        // rejects (or silently falls back to the real account for) a From
        // header that isn't a verified alias of the authenticated user.
        "From: " + INVOICE_BUSINESS.name + " <" + INVOICE_BUSINESS.email + ">",
        "To: " + email,
        "Subject: =?UTF-8?B?" + b64utf8(subject) + "?=",
        "MIME-Version: 1.0",
        "Content-Type: multipart/mixed; boundary=\"" + boundary + "\"",
        "",
        "--" + boundary,
        "Content-Type: text/plain; charset=UTF-8",
        "Content-Transfer-Encoding: base64",
        "",
        b64utf8(bodyText).replace(/.{76}/g, "$&\r\n"),
        "",
        "--" + boundary,
        "Content-Type: application/pdf; name=\"" + pdfFilename + "\"",
        "Content-Disposition: attachment; filename=\"" + pdfFilename + "\"",
        "Content-Transfer-Encoding: base64",
        "",
        pdfBase64.replace(/.{76}/g, "$&\r\n"),
        "--" + boundary + "--",
      ].join("\r\n");

      const r = await fetch("https://gmail.googleapis.com/gmail/v1/users/me/messages/send", {
        method: "POST",
        headers: { Authorization: "Bearer " + accessToken, "Content-Type": "application/json" },
        body: JSON.stringify({ raw: b64utf8(mime, true) }),
      });
      if (r.status === 401 || r.status === 403) throw new Error("needs-permission");
      if (!r.ok) throw new Error("Gmail send failed (" + r.status + ")");

      setEmailStatus("sent");
      if (onEmailSaved) onEmailSaved(email);
    } catch (e) {
      setEmailStatus(e.message === "needs-permission" ? "needs-permission" : "error:" + (e.message || "Couldn't send"));
    }
  };

  const downloadAsPdf = async () => {
    if (!newSheetId) return;
    setDownloading(true);
    try {
      const blob = await fetchInvoicePdfBlob();
      const url = window.URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = invoicePdfFilename();
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      window.URL.revokeObjectURL(url);
    } catch (e) {
      setError("PDF download failed. Try opening the sheet and downloading manually.");
    }
    setDownloading(false);
  };

  return (
    React.createElement("div", { style: styles.overlay, onClick: onClose },
      React.createElement("div", { style: styles.modal, onClick: (e) => e.stopPropagation() },
        React.createElement("div", { style: styles.modalHeader },
          React.createElement("div", { style: styles.modalTitle }, "Create Invoice"),
          React.createElement("button", { style: styles.closeBtn, onClick: onClose }, "\u00D7")
        ),
        React.createElement("div", { style: styles.jobInfo },
          React.createElement("div", { style: styles.jobName }, job.title),
          job.location && React.createElement("div", { style: styles.jobLoc }, "\uD83D\uDCCD " + job.location),
          React.createElement("div", { style: styles.jobDate }, now.toLocaleDateString("en-US", { weekday: "long", month: "long", day: "numeric" })),
          (checkInTime || checkOutTime) && React.createElement("div", { style: styles.jobTimes },
            checkInTime && React.createElement("span", null, "🟢 In: " + checkInTime),
            checkInTime && checkOutTime && React.createElement("span", null, " · "),
            checkOutTime && React.createElement("span", null, "🔴 Out: " + checkOutTime)
          )
        ),

        done ? (
          React.createElement("div", { style: styles.successBox },
            React.createElement("div", { style: styles.successIcon }, "\u2705"),
            React.createElement("div", { style: styles.successText }, done),

            !statusSaved ? (
              React.createElement("div", { style: styles.paymentSection },
                React.createElement("div", { style: styles.paymentLabel }, "Payment status"),
                React.createElement("div", { style: styles.paymentRow },
                  React.createElement("button", {
                    style: { ...styles.paymentBtn, ...(paymentStatus === "paid" ? styles.paymentBtnPaid : {}) },
                    onClick: () => !savingStatus && savePaymentStatus("paid"),
                    disabled: savingStatus
                  }, "✅ Paid"),
                  React.createElement("button", {
                    style: { ...styles.paymentBtn, ...(paymentStatus === "pending" ? styles.paymentBtnPending : {}) },
                    onClick: () => !savingStatus && savePaymentStatus("pending"),
                    disabled: savingStatus
                  }, "⏳ Awaiting Payment")
                ),
                savingStatus && React.createElement("div", { style: styles.savingText }, "Saving...")
              )
            ) : (
              React.createElement("div", { style: {
                ...styles.statusSavedBadge,
                background: paymentStatus === "paid" ? "#EAF3DE" : "#FAEEDA",
                color: paymentStatus === "paid" ? "#27500A" : "#633806"
              }}, paymentStatus === "paid" ? "✅ Marked as Paid" : "⏳ Marked as Awaiting Payment — added to Unpaid Accounts")
            ),

            sheetUrl && React.createElement("a", { href: sheetUrl, target: "_blank", rel: "noreferrer", style: styles.openSheetBtn }, "\uD83D\uDCC4 Open Invoice in Sheets"),
            newSheetId && React.createElement("button", {
              style: { ...styles.openSheetBtn, background: "#27500A", border: "none", cursor: "pointer", display: "block", margin: "0 auto 12px", textAlign: "center" },
              onClick: downloadAsPdf,
              disabled: downloading
            }, downloading ? "⏳ Generating PDF..." : "⬇️ Download as PDF"),
            sheetUrl && !emailPromptOpen && React.createElement("button", {
              style: { ...styles.openSheetBtn, background: "#fff", color: "#185FA5", border: "1px solid #185FA5", cursor: "pointer", display: "block", margin: "0 auto 12px", textAlign: "center" },
              onClick: () => { setEmailInput(emailInput || selectedCustomer?.email_address || ""); setEmailPromptOpen(true); setEmailStatus(""); },
            }, "✉️ Email Invoice"),
            sheetUrl && emailPromptOpen && React.createElement("div", { style: styles.paymentSection },
              emailStatus === "sent"
                ? React.createElement("div", { style: { fontSize: 13, color: "#27500A", fontWeight: 500 } }, "✅ Sent to " + emailInput.trim() + " with the invoice PDF attached.")
                : React.createElement(React.Fragment, null,
                    React.createElement("div", { style: styles.paymentLabel }, "Client's email"),
                    React.createElement("div", { style: { display: "flex", gap: 6 } },
                      React.createElement("input", {
                        style: { ...styles.input, flex: 1 }, type: "text", autoFocus: true, placeholder: "Search Google Contacts...",
                        value: contactQuery,
                        onChange: (e) => onContactQueryChange(e.target.value),
                      }),
                      contactStatus === "searching" && React.createElement("span", { style: { fontSize: 12, color: "#888", alignSelf: "center" } }, "...")
                    ),
                    contactStatus === "needs-permission" && React.createElement("div", { style: { fontSize: 13, color: "#A32D2D", marginTop: 6 } },
                      "TechPortal needs permission to search Google Contacts. Sign out and back in, and approve Contacts access."
                    ),
                    contactStatus === "api-disabled" && React.createElement("div", { style: { fontSize: 13, color: "#A32D2D", marginTop: 6 } },
                      "The People API isn't turned on for this project yet — in Google Cloud Console, go to APIs & Services → Library, search “People API”, and click Enable. Takes a minute or two to take effect."
                    ),
                    contactStatus === "error" && React.createElement("div", { style: { fontSize: 13, color: "#A32D2D", marginTop: 6 } }, "Couldn't search contacts."),
                    contactStatus === "empty" && React.createElement("div", { style: { fontSize: 13, color: "#888", marginTop: 6 } }, "No matching contacts found."),
                    contactErrorDetail && (contactStatus === "needs-permission" || contactStatus === "api-disabled" || contactStatus === "error") &&
                      React.createElement("div", { style: { fontSize: 11, color: "#999", marginTop: 2 } }, contactErrorDetail),
                    contactResults.length > 0 && React.createElement("div", { style: styles.searchResults },
                      contactResults.map((p, i) => {
                        const name = (p.names && p.names[0] && p.names[0].displayName) || "";
                        const addr = p.emailAddresses[0].value;
                        return React.createElement("div", {
                          key: addr + i, style: styles.searchResult,
                          onClick: () => { setEmailInput(addr); setContactResults([]); setContactStatus("idle"); setContactQuery(name || addr); },
                        },
                          name && React.createElement("div", { style: styles.searchResultName }, name),
                          React.createElement("div", { style: styles.searchResultEmail }, addr)
                        );
                      })
                    ),
                    React.createElement("input", {
                      style: { ...styles.input, marginTop: 8 }, type: "email", inputMode: "email", placeholder: "customer@example.com",
                      value: emailInput, onChange: (e) => setEmailInput(e.target.value),
                      onKeyDown: (e) => { if (e.key === "Enter") sendInvoiceEmail(); },
                      disabled: emailStatus === "sending",
                    }),
                    emailStatus === "needs-permission" && React.createElement("div", { style: { fontSize: 13, color: "#A32D2D", marginTop: 8 } },
                      "TechPortal needs permission to send email. Sign out and back in, and approve sending email. ",
                      React.createElement("button", { style: styles.linkBtn, onClick: () => openMailtoFallback(emailInput.trim()) }, "Open in mail app instead (no PDF attached)")
                    ),
                    emailStatus.startsWith("error:") && React.createElement("div", { style: { fontSize: 13, color: "#A32D2D", marginTop: 8 } },
                      emailStatus.slice(6) + " ",
                      React.createElement("button", { style: styles.linkBtn, onClick: () => openMailtoFallback(emailInput.trim()) }, "Open in mail app instead (no PDF attached)")
                    ),
                    React.createElement("div", { style: { display: "flex", gap: 8, marginTop: 10 } },
                      React.createElement("button", { style: { ...styles.backBtn }, onClick: () => { setEmailPromptOpen(false); setEmailInput(""); setEmailStatus(""); } }, "Cancel"),
                      React.createElement("button", {
                        style: { ...styles.sendBtn, opacity: emailStatus === "sending" ? 0.6 : 1 },
                        disabled: emailStatus === "sending", onClick: sendInvoiceEmail,
                      }, emailStatus === "sending" ? "Sending…" : "✉️ Send with PDF")
                    )
                  )
            ),
            React.createElement("button", { style: styles.doneBtn, onClick: onClose }, "Done")
          )
        ) : step === "type" ? (
          React.createElement("div", null,
            React.createElement("div", { style: styles.sectionLabel }, "How do you want to invoice this client?"),
            React.createElement("div", { style: styles.typeRow },
              React.createElement("button", { style: styles.typeBtn, onClick: () => { setInvoiceType("square"); setStep("details"); } },
                React.createElement("div", { style: styles.typeBtnIcon }, "\uD83D\uDFE6"),
                React.createElement("div", { style: styles.typeBtnLabel }, "Square"),
                React.createElement("div", { style: styles.typeBtnSub }, "Email invoice, pay online")
              ),
              React.createElement("button", { style: styles.typeBtn, onClick: () => { setInvoiceType("sheets"); setStep("details"); } },
                React.createElement("div", { style: styles.typeBtnIcon }, "\uD83D\uDCCA"),
                React.createElement("div", { style: styles.typeBtnLabel }, "Google Sheets"),
                React.createElement("div", { style: styles.typeBtnSub }, "Creates formatted invoice")
              )
            )
          )
        ) : (
          React.createElement("div", null,
            React.createElement("div", { style: styles.fieldGroup },
              React.createElement("label", { style: styles.fieldLabel }, "Client name"),
              React.createElement("input", { style: styles.input, type: "text", placeholder: "e.g. Tavern 13", value: clientName, onChange: (e) => setClientName(e.target.value) })
            ),
            React.createElement("div", { style: styles.fieldGroup },
              React.createElement("label", { style: styles.fieldLabel }, "Number of taps"),
              React.createElement("input", { style: styles.input, type: "number", min: "1", placeholder: "e.g. 10", value: taps, autoFocus: !taps, onChange: (e) => setTaps(e.target.value) })
            ),
            React.createElement("div", { style: styles.fieldGroup },
              React.createElement("label", { style: styles.fieldLabel }, "Price per tap ($)"),
              React.createElement("input", { style: styles.input, type: "number", min: "1", placeholder: "e.g. 15", value: pricePerTap, autoFocus: !!taps, onChange: (e) => setPricePerTap(e.target.value) })
            ),
            total && React.createElement("div", { style: styles.totalBox },
              React.createElement("span", { style: styles.totalLabel }, "Total"),
              React.createElement("span", { style: styles.totalVal }, "$" + total)
            ),
            invoiceType === "square" && (
              React.createElement("div", { style: styles.fieldGroup },
                React.createElement("label", { style: styles.fieldLabel }, "Search Square customer"),
                React.createElement("div", { style: { display: "flex", gap: 8 } },
                  React.createElement("input", { style: { ...styles.input, flex: 1 }, type: "text", placeholder: "Type client name...", value: searchQuery, onChange: (e) => setSearchQuery(e.target.value) }),
                  React.createElement("button", { style: styles.searchBtn, onClick: () => searchSquareCustomers(searchQuery) }, searching ? "..." : "Search")
                ),
                searchResults.length > 0 && React.createElement("div", { style: styles.searchResults },
                  searchResults.map((c) => {
                    const name = [c.given_name, c.family_name].filter(Boolean).join(" ") || c.company_name || "Unknown";
                    return React.createElement("div", { key: c.id, style: { ...styles.searchResult, ...(selectedCustomer && selectedCustomer.id === c.id ? styles.searchResultSelected : {}) }, onClick: () => setSelectedCustomer(c) },
                      React.createElement("div", { style: styles.searchResultName }, name),
                      c.email_address && React.createElement("div", { style: styles.searchResultEmail }, c.email_address)
                    );
                  })
                ),
                selectedCustomer && React.createElement("div", { style: styles.selectedCustomer }, "\u2713 " + ([selectedCustomer.given_name, selectedCustomer.family_name].filter(Boolean).join(" ") || selectedCustomer.company_name))
              )
            ),
            error && React.createElement("div", { style: styles.errorBox }, error),
            React.createElement("div", { style: styles.actionRow },
              React.createElement("button", { style: styles.backBtn, onClick: () => setStep("type") }, "\u2190 Back"),
              invoiceType === "square"
                ? React.createElement("button", { style: { ...styles.sendBtn, opacity: (!total || !selectedCustomer || sending) ? 0.5 : 1 }, disabled: !total || !selectedCustomer || sending, onClick: sendSquareInvoice }, sending ? "Sending..." : "Send Square Invoice")
                : React.createElement("button", { style: { ...styles.sendBtn, opacity: (!total || !clientName || sending) ? 0.5 : 1 }, disabled: !total || !clientName || sending, onClick: createSheetsInvoice }, sending ? "Creating..." : "Create Invoice")
            )
          )
        )
      )
    )
  );
}

const styles = {
  // Invoice is opened from the ✉️ Invoice button inside JobDetailModal,
  // which stays mounted underneath (zIndex 3000) rather than closing
  // itself first — so this has to sit above that or it renders hidden
  // behind it, which is what was happening at zIndex 1000.
  overlay: { position: "fixed", top: 0, left: 0, right: 0, bottom: 0, background: "rgba(0,0,0,0.5)", display: "flex", alignItems: "center", justifyContent: "center", zIndex: 3500, padding: "1rem" },
  modal: { background: "#fff", borderRadius: 16, width: "100%", maxWidth: 440, maxHeight: "90vh", overflowY: "auto" },
  modalHeader: { display: "flex", justifyContent: "space-between", alignItems: "center", padding: "1rem 1.25rem", borderBottom: "0.5px solid #e0e0e0" },
  modalTitle: { fontSize: 16, fontWeight: 600, color: "#1a1a1a" },
  closeBtn: { fontSize: 22, background: "none", border: "none", cursor: "pointer", color: "#888", lineHeight: 1 },
  jobInfo: { padding: "1rem 1.25rem", background: "#f5f5f3", borderBottom: "0.5px solid #e0e0e0" },
  jobName: { fontSize: 15, fontWeight: 600, color: "#1a1a1a", marginBottom: 2 },
  jobLoc: { fontSize: 13, color: "#666", marginBottom: 2 },
  jobDate: { fontSize: 12, color: "#888" },
  jobTimes: { fontSize: 12, color: "#185FA5", marginTop: 4, fontWeight: 500 },
  sectionLabel: { fontSize: 13, color: "#888", padding: "1rem 1.25rem 0.5rem" },
  typeRow: { display: "flex", gap: 12, padding: "0 1.25rem 1.25rem" },
  typeBtn: { flex: 1, padding: "1rem", border: "0.5px solid #e0e0e0", borderRadius: 12, background: "#fff", cursor: "pointer", textAlign: "center" },
  typeBtnIcon: { fontSize: 24, marginBottom: 6 },
  typeBtnLabel: { fontSize: 14, fontWeight: 600, color: "#1a1a1a", marginBottom: 2 },
  typeBtnSub: { fontSize: 11, color: "#888" },
  fieldGroup: { padding: "0 1.25rem 0.75rem" },
  fieldLabel: { fontSize: 12, color: "#888", display: "block", marginBottom: 4 },
  input: { width: "100%", padding: "10px 12px", fontSize: 14, border: "0.5px solid #ccc", borderRadius: 8, background: "#fff", color: "#1a1a1a", boxSizing: "border-box" },
  totalBox: { display: "flex", justifyContent: "space-between", alignItems: "center", margin: "0 1.25rem 0.75rem", padding: "0.75rem 1rem", background: "#EAF3DE", borderRadius: 8 },
  totalLabel: { fontSize: 13, color: "#27500A", fontWeight: 500 },
  totalVal: { fontSize: 22, fontWeight: 700, color: "#27500A" },
  searchBtn: { padding: "10px 16px", background: "#185FA5", color: "#fff", border: "none", borderRadius: 8, cursor: "pointer", fontSize: 13, fontWeight: 500, whiteSpace: "nowrap" },
  searchResults: { marginTop: 6, border: "0.5px solid #e0e0e0", borderRadius: 8, overflow: "hidden" },
  searchResult: { padding: "10px 12px", cursor: "pointer", borderBottom: "0.5px solid #f0f0f0" },
  searchResultSelected: { background: "#E6F1FB" },
  searchResultName: { fontSize: 14, fontWeight: 500, color: "#1a1a1a" },
  searchResultEmail: { fontSize: 12, color: "#888" },
  selectedCustomer: { marginTop: 6, fontSize: 13, color: "#27500A", fontWeight: 500 },
  errorBox: { margin: "0 1.25rem 0.75rem", padding: "0.75rem", background: "#FCEBEB", borderRadius: 8, fontSize: 13, color: "#A32D2D" },
  linkBtn: { background: "none", border: "none", padding: 0, color: "#185FA5", textDecoration: "underline", cursor: "pointer", fontSize: 13 },
  actionRow: { display: "flex", gap: 8, padding: "0.75rem 1.25rem 1.25rem" },
  backBtn: { padding: "10px 16px", background: "#f5f5f3", color: "#555", border: "none", borderRadius: 8, cursor: "pointer", fontSize: 13 },
  sendBtn: { flex: 1, padding: "10px 16px", background: "#185FA5", color: "#fff", border: "none", borderRadius: 8, cursor: "pointer", fontSize: 13, fontWeight: 600 },
  successBox: { padding: "2rem 1.25rem", textAlign: "center" },
  successIcon: { fontSize: 40, marginBottom: 12 },
  successText: { fontSize: 14, color: "#27500A", marginBottom: 16, lineHeight: 1.5 },
  paymentSection: { margin: "0 0 16px", padding: "1rem", background: "#f5f5f3", borderRadius: 12 },
  paymentLabel: { fontSize: 12, color: "#888", fontWeight: 600, textTransform: "uppercase", letterSpacing: "0.04em", marginBottom: 10 },
  paymentRow: { display: "flex", gap: 8 },
  paymentBtn: { flex: 1, padding: "10px 12px", borderRadius: 8, border: "0.5px solid #ccc", background: "#fff", color: "#555", cursor: "pointer", fontSize: 13, fontWeight: 500 },
  paymentBtnPaid: { background: "#EAF3DE", color: "#27500A", borderColor: "#27500A" },
  paymentBtnPending: { background: "#FAEEDA", color: "#633806", borderColor: "#633806" },
  savingText: { fontSize: 12, color: "#888", marginTop: 8 },
  statusSavedBadge: { margin: "0 0 12px", padding: "0.75rem 1rem", borderRadius: 8, fontSize: 14, fontWeight: 500 },
  openSheetBtn: { display: "block", margin: "0 auto 12px", padding: "10px 20px", background: "#185FA5", color: "#fff", borderRadius: 8, textDecoration: "none", fontSize: 14, fontWeight: 500 },
  doneBtn: { padding: "10px 24px", background: "#f5f5f3", color: "#555", border: "none", borderRadius: 8, cursor: "pointer", fontSize: 14 },
};
