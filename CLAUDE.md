# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this is

TechPortal is a single-user (two allowed accounts) mobile-first PWA that a field service tech uses to run their workday: pull today's jobs from Google Calendar, check in/out via GPS geofencing, log mileage, track revenue and unpaid invoices, and send Square invoices. It doubles as a personal dashboard (Etsy shop stats, a golf scorecard page) for the same user. There is no traditional backend database — **Google Sheets is the database**, and Google Calendar is the job source of truth.

## Commands

```
npm run dev       # start Vite dev server
npm run build      # production build (node node_modules/vite/bin/vite.js build)
npm run preview    # preview the production build
```

There is no test suite, linter, or type checker configured in this repo — don't invent commands for them.

Deployment is via Vercel (`vercel.json` present, `.vercel/` linked). `api/*.js` files are deployed as Vercel serverless functions; there's no separate backend server/process.

## Environment variables

Split between client-exposed (Vite, must be prefixed `VITE_`) and server-only (Vercel functions, `process.env`, never bundled to the client):

- Client: `VITE_MAPS_API_KEY` (Google Maps JS API + Street View + Distance Matrix — used in `Dashboard.jsx` and `JobCard.jsx`), `VITE_FIREBASE_DB_URL` (Firebase Realtime Database URL — `GolfScorecard.jsx`'s live scorecard sync, called via plain REST/fetch, no Firebase SDK), `VITE_VAPID_PUBLIC_KEY` (Web Push VAPID public key — `QuoteGenerator.jsx`'s "notifications" bell uses it to subscribe the browser via `PushManager`; also read server-side, see below)
- Server (`api/*.js`): `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` (OAuth token exchange/refresh), `GOOGLE_GEOCODE_KEY` (geocoding proxy, also reused server-side by `api/quote-lead.js` for geocoding + Distance Matrix), `ETSY_API_KEY`, `ETSY_SHARED_SECRET` (Etsy shop stats), `SQUARE_TOKEN`, `SQUARE_LOCATION` (invoicing), `RESEND_API_KEY` + `QUOTE_LEAD_EMAIL_TO` (optional as a pair — email notification for `api/quote-lead.js`; if either is unset, the email step is just skipped, since the Website Leads list + phone push notification can cover the same job on their own. At least one of this pair or the Firebase pair below must be configured, though, or an incoming lead has nowhere to go and the endpoint errors), `QUOTE_LEAD_EMAIL_FROM` (optional — defaults to Resend's unverified sandbox sender, which can only deliver to the Resend account's own verified email; set this to a verified-domain address once one exists), `FIREBASE_DB_SECRET` (Firebase Realtime Database legacy secret — lets `api/quote-lead.js` and `api/quote-leads.js` read/write the `/quoteLeads` and `/pushSubscriptions` paths via `?auth=` even though its security rules deny public access, unlike the open `/golfRooms` path; get it from Firebase Console → Project Settings → Service Accounts → Database secrets), `ANTHROPIC_API_KEY` (optional — lets `api/quote-lead.js` draft a customer-reply suggestion with Claude for each incoming lead; the endpoint works fine without it, it just skips drafting), `VAPID_PRIVATE_KEY` (optional — pairs with the client's `VITE_VAPID_PUBLIC_KEY`, lets `api/_push.js` sign Web Push messages via the `web-push` package; without both VAPID vars + `FIREBASE_DB_SECRET` set, push notifications are silently skipped, same graceful-degradation pattern as the other optional integrations here). Note `api/quote-lead.js`/`api/quote-leads.js`/`api/_push.js` also read the **client** `VITE_FIREBASE_DB_URL` and `VITE_VAPID_PUBLIC_KEY` vars directly via `process.env` — Vercel serverless functions can see any project env var regardless of the `VITE_` prefix, that prefix only controls what Vite bundles into client JS.

The Google OAuth client ID for the frontend login button is hardcoded in `src/main.jsx`, not read from env.

`.env` / `.env.local` in this repo currently only declare a handful of these locally — most are configured directly in the Vercel project, so don't assume a var is unused just because it's absent from the local `.env` files.

## Architecture

### Auth flow (Google OAuth, no database for sessions)

- `App.jsx` uses `@react-oauth/google`'s `flow: "auth-code"` to get an authorization code, then trades it for tokens via `api/auth.js`, which exchanges the code with Google and sets the refresh token as an **httpOnly cookie** (`tp_refresh`). The access token is returned to the client and kept in React state + `localStorage` (`google_token`, `google_token_expiry`).
- Access is gated by a hardcoded allowlist (`ALLOWED_EMAILS` in `App.jsx`) checked against the Google profile email after login — there is no broader user system.
- `api/refresh.js` reads the `tp_refresh` cookie and silently mints a new access token; `App.jsx` calls this on a 50-minute timer (tokens last 60 min), on `visibilitychange`/`online` events (to recover from a backgrounded/suspended tab), and with retry/backoff — see the extensive comments around `silentRefresh` in `App.jsx` before touching this logic, it encodes several field-observed race conditions (concurrent refreshes, false-positive network errors vs. real 401s).
- The OAuth scopes requested include Calendar, Sheets, and Drive — the same access token is reused directly from the client to call the Google Calendar/Sheets/Drive REST APIs (no separate backend proxy for those, unlike Etsy/geocode/Square which do proxy through `api/`).

### Data model: Google Sheets as the database

There is no SQL/NoSQL database. `Dashboard.jsx` lazily finds-or-creates a spreadsheet named by `LOG_SHEET_NAME` (`"TechPortal Job Log 2026"`) via the Drive API, then manages several tabs within it directly via the Sheets API:
- `Job Log` — append-only log of completed jobs (date, job, check-in time, distance, invoice sent, notes)
- `Job Status` (`STATUS_SHEET_NAME`) — per-day per-job status rows (checked in/out, completed, payment status), the source of truth reloaded on every date change (`loadJobStatuses`)
- `Accounts Receivable` (`AR_SHEET_NAME`) — unpaid-invoice tracking that persists across days (loaded once per session, not per selected date)

Sheet/tab bootstrap functions (`getOrCreateLogSheet`, `ensureStatusTab`, `ensureARTab`) are idempotent — always check for the tab before creating it and writing headers.

**Jobs themselves come from Google Calendar**, not Sheets — `useCalendarJobs.js` pulls events from two calendars (`primary` and a "Beer Line Cleaning" calendar ID) for the selected day, merges/dedupes them, and filters out non-job events. `Dashboard.jsx` further filters out personal entries via a manually maintained title-pattern blacklist (`NON_JOB_TITLE_PATTERNS`) since personal and work events share the same calendar with no other distinguishing field — extend this list rather than trying to find a structural way to separate them.

### Offline-first local state and write reconciliation

Because this is used in the field with unreliable connectivity, `Dashboard.jsx` layers a lot of resilience on top of the Sheets round-trips:
- Status writes go through a pending-save queue (`pendingStatusRef`, mirrored to `localStorage` under `techportal_pendingSaves` via `persistPending`) so an in-flight write survives a killed/reloaded tab and gets retried (`flushStatusSaves`).
- `recentlyConfirmedRef` guards against a subtler bug: a write that Sheets has *acknowledged* can still be invisible to a read moments later (eventual consistency), which would otherwise look like the write silently reverted. Recently-confirmed writes are trusted over a conflicting read for a grace window (`RECENT_CONFIRM_GRACE_MS`).
- `checkInLockRef` / `cascadedTodayRef` guard against duplicate check-ins from double-taps or the geofence watcher re-firing.
- Most per-day state (mileage log, GPS track, job values, debug log, job status cache) is stored in `localStorage` under keys namespaced by the day (e.g. `mileageLog_<dateString>`). A pruning pass removes old daily keys to avoid hitting storage quota after months of use — keep that in mind if you add another daily-keyed cache.

### Geofencing (check-in/out automation)

Runs both in the foreground (`Dashboard.jsx`, using `navigator.geolocation`) and in the background via the service worker (`public/sw.js`), which caches geofence data (job coordinates, checked-in/completed state) so auto check-in/out can keep working when the tab isn't focused. `syncGeofenceDataToSW` pushes the latest state to the SW whenever it changes. GPS accuracy handling is deliberately tiered (see `GEOFENCE_HARD_ACCURACY_CUTOFF_M` comments in `Dashboard.jsx`): readings worse than the hard cutoff are discarded outright, but degraded-but-usable readings (common indoors) are compensated for rather than thrown away.

### Calendar rescheduling ("cascade")

When a job's actual check-in time drifts meaningfully from its scheduled time, `cascadeReschedule`/`shiftCalendarEventTime`/`maybeUpdateRecurringSeries` in `Dashboard.jsx` can shift that event (and optionally the rest of the day's recurring series) on the calendar itself, gated by `CASCADE_THRESHOLD_MS` so small drift is ignored. This mutates the user's actual Google Calendar — be careful with changes here.

### Component structure

- `App.jsx` — auth/session shell, PWA install prompt, routes to `GolfScorecard` for `/golf` or `Dashboard` otherwise
- `Dashboard.jsx` — the app; large by design (state, Sheets I/O, geofencing, invoicing, AR, rescheduling all live here rather than being split into hooks/services)
- `useCalendarJobs.js` — the one piece of data-fetching pulled into a hook
- `JobCard.jsx` / `JobDetailModal.jsx` — per-job UI, Street View preview. Also shows a tappable phone number and today's hours/open-now status, auto-discovered the same way as the client logo/website (see `api/places.js`/`autoLookupWebsite` in `Dashboard.jsx`) — website/phone are cached forever in the "Client Websites" sheet tab (same row, now 4 columns: key/name/website/phone), but hours are deliberately re-fetched once per calendar day instead (localStorage-only, `clientHours` state) since hours can actually change (holidays, seasonal adjustments) where a website/phone number essentially never does.
- `InvoiceModal.jsx` — two invoicing paths: Square (via `api/square-customers.js`/`api/square-send-invoice.js`, proxied server-side since Square's API doesn't send CORS headers for a direct client call — `api/invoice.js` is the deprecated predecessor, kept only so its old URL 410s instead of 404ing) or Google Sheets (copies a Drive invoice template, fills it in via the Sheets API, formats a pay button/checks-payable bar to match the brand). The Sheets path can also email the invoice straight from the signed-in Gmail account with the exported PDF attached (`gmail.send` scope, multipart MIME built by hand — same approach as `QuoteGenerator.jsx`'s email button, just with a base64 PDF part added) instead of only offering a mailto: link; mailto: remains as a fallback if the Gmail send fails (e.g. a session that predates the `gmail.send` scope grant). The email-prompt step also lets the tech search Google Contacts directly (People API `people:searchContacts`, `contacts.readonly` scope) instead of typing an address — a one-off `people.connections.list` warm-up call fires on modal mount, since `searchContacts` only searches a locally-warmed cache and returns nothing useful until that's been called at least once. Whatever email a send actually succeeds to is cached per-client in the "Client Websites" sheet tab (now a 5th `Email` column alongside website/phone, via `Dashboard.jsx`'s `saveClientWebsite`/`handleInvoiceEmailSaved`) so it's pre-filled (`job.presetEmail`) next time that client is invoiced — safe to auto-fill, unlike price-per-tap, since it's never guessed, only ever an address a prior send actually used.
- `RescheduleModal.jsx`, `DriveMode.jsx` (turn-by-turn-style nav view), `EtsyStats.jsx` (separate Etsy shop dashboard panel), `GolfScorecard.jsx` (standalone page, unrelated feature sharing this app's auth/deploy)
- `QuoteGenerator.jsx` — in-app quote calculator (menu-triggered modal, localStorage-only, no Sheets). Shares Google Maps distance logic with `Dashboard.jsx` via `src/mapsUtils.js` (kept as its own module specifically to avoid a circular import between the two, since `Dashboard.jsx` renders `QuoteGenerator.jsx`)
- `api/*.js` — thin Vercel serverless proxies; keep secrets server-side here rather than moving calls to the client. `api/quote-lead.js` is the one exception to "proxy for this app's own client": it's a public endpoint meant to be called cross-origin from the separate tapbeercleaning.com website's quote-request form, so it does its own CORS allowlisting (`ALLOWED_ORIGINS`) and honeypot spam check rather than assuming a trusted same-origin caller. It duplicates `QuoteGenerator.jsx`'s pricing math (different module system — can't import a browser ESM component from a serverless function) — update both if pricing rules change. On success it emails the computed quote + lead contact info to the shop owner via Resend, and (if `FIREBASE_DB_SECRET` is configured) also pushes the lead into Firebase RTDB's `/quoteLeads` path. If `ANTHROPIC_API_KEY` is set, it also asks Claude to draft a customer-facing reply (grounded strictly in the computed quote numbers and whatever the customer actually wrote — instructed not to invent availability/pricing/policy) and attaches it to the lead as `draftReply`; this is never sent automatically, it's just pre-filled into `QuoteGenerator.jsx`'s reply textarea (`leadDraftReply` state, takes priority over the template-based `buildReply()`) for the tech to review/edit/send themselves via the existing Text/Voice/Email buttons. `api/quote-leads.js` is the read/dismiss counterpart `QuoteGenerator.jsx`'s "Website Leads" section actually calls — it's a separate file (rather than folding into `quote-lead.js`) specifically so the browser never needs `FIREBASE_DB_SECRET` itself; unlike `/golfRooms`, `/quoteLeads` holds real customer PII (name/email/phone/address) so its Firebase rules should deny public read/write entirely (`{"quoteLeads": {".read": false, ".write": false}}`), with only these two server-side endpoints bypassing that via the secret.

`api/quote-lead.js` also triggers a real phone push notification (via `api/_push.js`, using the `web-push` package + VAPID keys) to every subscribed device whenever a new lead comes in — this works even if TechPortal isn't open, unlike the purely local/foreground notification patterns elsewhere in the app (e.g. `Dashboard.jsx`'s geofence tracking notification). `QuoteGenerator.jsx` has a bell button next to "Website Leads" that subscribes the current browser via the `PushManager` API and saves the subscription into Firebase RTDB's `/pushSubscriptions` path — via `api/quote-leads.js` (POST `{subscription}` to save / DELETE `{endpoint}` to remove), folded into that same file rather than its own endpoint specifically because Vercel's Hobby plan caps a deployment at 12 serverless functions and a 13th `api/*.js` file broke the build; same secret-gated pattern as `/quoteLeads` either way — the browser never holds `FIREBASE_DB_SECRET`. `public/sw.js` has the matching `push` event listener that actually shows the notification, plus a `notificationclick` handler that re-focuses (or opens, via `/?openLeads=1`) the app and posts a message Dashboard.jsx listens for to auto-open the Quote Generator. Entirely optional like the other integrations above: without `VITE_VAPID_PUBLIC_KEY`/`VAPID_PRIVATE_KEY`/`FIREBASE_DB_SECRET` all set, `sendPushToAllSubscribers()` is a silent no-op and the rest of the lead pipeline (email, AI draft, Firebase lead list) is unaffected.

**Vercel Hobby plan note**: capped at 12 serverless functions per deployment — every file directly in `api/` (except underscore-prefixed ones like `api/_push.js`, which Vercel doesn't deploy as a route) counts against that. Check the count before adding a new `api/*.js` file; fold new server-side logic into an existing endpoint (distinguished by method/body shape, like `api/quote-leads.js` does) rather than adding a 13th file, or the build fails outright with "No more than 12 Serverless Functions can be added to a Deployment on the Hobby plan."

### PWA / service worker

`public/sw.js` does app-shell caching plus the background geofence support described above. Bump `CACHE_NAME`'s version suffix (currently `techportal-v5`) when changing cached asset behavior, matching the existing pattern.

## Notes

- `APP_VERSION` in `Dashboard.jsx` is a manually maintained version string shown in the UI/debug export — bump it when making user-visible changes, following existing commit message conventions (`vX.Y.Z` in the message).
- `GolfScorecard.jsx` keeps its own separate `GOLF_VERSION` constant (shown as a badge next to its page title) — bump it on user-visible changes to that file specifically, independent of `APP_VERSION`, since it's a standalone feature with its own change history.
- `GolfScorecard.jsx`'s "Share Scorecard" live-sync feature talks directly to a Firebase Realtime Database (`VITE_FIREBASE_DB_URL`) via its plain REST API — no Firebase SDK/npm dependency, just `fetch()` against `<dbUrl>/golfRooms/<roomId>.json`. Security rules on that project scope `/golfRooms/{roomId}` to open read/write (anyone with the room id — same trust model as "anyone with the link"). Room ids are generated client-side (`genRoomId`), not server-assigned. It's poll-based (~4s), last-write-wins — a first attempt at this used jsonblob.com (a free keyless JSON store) but its response shape didn't behave as documented from the client, so it was swapped for Firebase.
- Comments in `Dashboard.jsx` and `App.jsx` frequently document *why* a piece of defensive logic exists (specific field-observed bugs/races) — read them before "simplifying" that code, the edge cases are usually the point.
