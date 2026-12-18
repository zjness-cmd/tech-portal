/**
 * ServiceChannel → Google Calendar work-order sync (Google Apps Script)
 * ---------------------------------------------------------------------
 * Reads the daily "Cheesecake Factory Open Work Order Report" email from
 * ServiceChannel, takes each work order (Tracking Number / Store / dates /
 * trade) from the attached CSV, and writes the WO number into the
 * description of the matching Cheesecake Factory job on Google Calendar.
 *
 * This runs on Google's servers (not inside TechPortal), so it works even
 * when the app is closed. TechPortal only rewrites its own
 * "---TechPortal---" block in an event description, so the WO line this
 * script adds is left alone.
 *
 * SETUP (one time, ~5 min):
 *   1. Go to https://script.google.com → New project. Paste this whole file
 *      in place of the sample code. Name the project e.g. "WO → Calendar".
 *   2. Fill in STORE_MAP below (store number → a word in that store's
 *      calendar event title or location, e.g. its city).
 *   3. Pick `testRun` in the function dropdown → Run. Approve the Gmail +
 *      Calendar permissions. Check the Execution log: it shows exactly what
 *      it WOULD change, without changing anything.
 *   4. When that looks right, pick `installTrigger` → Run. From then on
 *      `syncWorkOrders` runs every hour on its own.
 */

// ── Config ────────────────────────────────────────────────────────────────
const CONFIG = {
  // Gmail search for the report emails.
  GMAIL_QUERY: 'subject:"Cheesecake Factory Open Work Order Report" newer_than:3d',

  // Same two calendars TechPortal reads jobs from (src/hooks/useCalendarJobs.js).
  CALENDAR_IDS: [
    'primary',
    'f2nn520vkuublps8kegfbg45ts@group.calendar.google.com',
  ],

  // Only events whose title contains this (case-insensitive) are candidates.
  EVENT_KEYWORD: 'cheesecake',

  // Store number (no leading zeros) → text found in that store's event
  // title or location. FILL THESE IN, e.g.:
  //   203: 'Pasadena',
  //   53:  'Irvine',
  // A store whose number itself appears in the event (e.g. "#203",
  // "Store 0203") matches without being listed here.
  STORE_MAP: {
    // 203: '',
    // 53: '',
  },

  // If no matching event is found, create an all-day placeholder event on
  // the scheduled date (in the Beer Line calendar). Off by default so the
  // script never creates jobs you didn't put on the calendar yourself.
  CREATE_IF_MISSING: false,

  // Email you once per work order the script couldn't place on the calendar.
  NOTIFY_UNMATCHED: true,
};

// ── Entry points ──────────────────────────────────────────────────────────
function syncWorkOrders() { run_(false); }
function testRun() { run_(true); }

function installTrigger() {
  ScriptApp.getProjectTriggers()
    .filter(t => t.getHandlerFunction() === 'syncWorkOrders')
    .forEach(t => ScriptApp.deleteTrigger(t));
  ScriptApp.newTrigger('syncWorkOrders').timeBased().everyHours(1).create();
  Logger.log('Installed: syncWorkOrders will run every hour.');
}

// ── Core ──────────────────────────────────────────────────────────────────
function run_(dryRun) {
  const workOrders = readLatestReport_();
  if (!workOrders.length) { Logger.log('No work orders found in recent report emails.'); return; }

  const unmatched = [];
  workOrders.forEach(wo => {
    const event = findEventFor_(wo);
    if (event) {
      const desc = event.getDescription() || '';
      if (desc.indexOf(wo.tn) !== -1) {
        Logger.log('✓ WO ' + wo.tn + ' already on "' + event.getTitle() + '" (' + fmt_(event.getStartTime()) + ')');
        return;
      }
      Logger.log((dryRun ? '[dry run] would add' : '+ Adding') + ' WO ' + wo.tn +
        ' → "' + event.getTitle() + '" (' + fmt_(event.getStartTime()) + ')');
      if (!dryRun) event.setDescription(desc ? woLine_(wo) + '\n\n' + desc : woLine_(wo));
    } else if (CONFIG.CREATE_IF_MISSING && wo.scheduled) {
      Logger.log((dryRun ? '[dry run] would create' : '+ Creating') + ' event for WO ' + wo.tn);
      if (!dryRun) {
        const cal = CalendarApp.getCalendarById(CONFIG.CALENDAR_IDS[1]) || CalendarApp.getDefaultCalendar();
        cal.createAllDayEvent('Cheesecake Factory #' + wo.store + ' – WO ' + wo.tn, wo.scheduled,
          { description: woLine_(wo) });
      }
    } else {
      Logger.log('✗ No calendar event found for WO ' + wo.tn + ' (Store ' + wo.store + ')');
      unmatched.push(wo);
    }
  });

  if (!dryRun && CONFIG.NOTIFY_UNMATCHED && unmatched.length) notifyUnmatched_(unmatched);
}

// Newest report email only: each day's report is the full current list of
// open WOs, so older reports are just stale copies.
function readLatestReport_() {
  const threads = GmailApp.search(CONFIG.GMAIL_QUERY, 0, 10);
  let latest = null;
  threads.forEach(t => t.getMessages().forEach(m => {
    if (!latest || m.getDate() > latest.getDate()) latest = m;
  }));
  if (!latest) return [];
  Logger.log('Using report: "' + latest.getSubject() + '"');

  // Preferred source: the CSV attachment (has dates + trade).
  const csv = latest.getAttachments().find(a => /\.csv$/i.test(a.getName()));
  if (csv) {
    const rows = Utilities.parseCsv(csv.getDataAsString());
    const header = rows.shift().map(h => h.trim().toLowerCase());
    const col = name => header.findIndex(h => h.indexOf(name) === 0);
    const iTn = col('tracking'), iLoc = col('location'), iCall = col('call date'),
          iSched = col('scheduled'), iExp = col('expiration'), iCat = col('category'), iTrade = col('trade');
    return rows.filter(r => r[iTn] && r[iTn].trim()).map(r => ({
      tn: r[iTn].trim(),
      store: String(parseInt(r[iLoc], 10)),
      callDate: parseDate_(r[iCall]),
      scheduled: parseDate_(r[iSched]),
      expires: parseDate_(r[iExp]),
      category: iCat >= 0 ? (r[iCat] || '').trim() : '',
      trade: iTrade >= 0 ? (r[iTrade] || '').trim() : '',
    }));
  }

  // Fallback: "TN: 372841335 (Store:0203)" lines in the email body.
  const out = [];
  const re = /TN:\s*(\d+)\s*\(Store:\s*(\d+)\)/g;
  let m;
  const body = latest.getPlainBody();
  while ((m = re.exec(body))) out.push({ tn: m[1], store: String(parseInt(m[2], 10)) });
  return out;
}

// Look for a Cheesecake event for this store between the call date and the
// scheduled/expiration date (+1 day). "Scheduled Date" in these reports is
// effectively the deadline, so the actual visit can be any day before it.
// Without dates, look from 14 days back to 14 days ahead.
function findEventFor_(wo) {
  const today = new Date();
  let start = wo.callDate || addDays_(today, -14);
  let end = addDays_(wo.expires || wo.scheduled || addDays_(today, 13), 1);
  if (end - start > 60 * 864e5) start = addDays_(end, -60);

  const candidates = [];
  CONFIG.CALENDAR_IDS.forEach(id => {
    const cal = id === 'primary' ? CalendarApp.getDefaultCalendar() : CalendarApp.getCalendarById(id);
    if (!cal) return;
    cal.getEvents(start, end).forEach(e => {
      if (e.getTitle().toLowerCase().indexOf(CONFIG.EVENT_KEYWORD) !== -1) candidates.push(e);
    });
  });
  if (!candidates.length) return null;

  // An event that already holds this WO wins (keeps re-runs stable).
  const already = candidates.find(e => (e.getDescription() || '').indexOf(wo.tn) !== -1);
  if (already) return already;

  const matches = candidates.filter(e => matchesStore_(e, wo.store));
  if (matches.length) {
    // Prefer the next upcoming visit; otherwise the most recent past one.
    matches.sort((a, b) => a.getStartTime() - b.getStartTime());
    return matches.find(e => e.getEndTime() >= today) || matches[matches.length - 1];
  }
  return null;
}

function matchesStore_(event, store) {
  const text = [event.getTitle(), event.getLocation(), event.getDescription()].join(' ').toLowerCase();
  const hint = CONFIG.STORE_MAP[store];
  if (hint && text.indexOf(String(hint).toLowerCase()) !== -1) return true;
  // "#203", "#0203", "store 203", "store:0203"
  return new RegExp('(#|store[\\s:#]*)0*' + store + '\\b').test(text);
}

function woLine_(wo) {
  const extra = [wo.trade, wo.scheduled ? 'due ' + fmt_(wo.scheduled) : ''].filter(Boolean).join(' · ');
  return 'ServiceChannel WO#: ' + wo.tn + ' (Store ' + ('0000' + wo.store).slice(-4) + ')' +
    (extra ? ' — ' + extra : '');
}

function notifyUnmatched_(list) {
  const props = PropertiesService.getScriptProperties();
  const fresh = list.filter(wo => !props.getProperty('notified_' + wo.tn));
  if (!fresh.length) return;
  const lines = fresh.map(wo => '• WO ' + wo.tn + ' — Store ' + wo.store +
    (wo.scheduled ? ' — due ' + fmt_(wo.scheduled) : '') + (wo.trade ? ' — ' + wo.trade : ''));
  MailApp.sendEmail(Session.getActiveUser().getEmail(),
    'Work orders not on your calendar (' + fresh.length + ')',
    'These ServiceChannel work orders have no matching Cheesecake Factory event on your calendar:\n\n' +
    lines.join('\n') + '\n\nAdd the job (or a STORE_MAP entry in the script) and the WO# will be filled in on the next hourly run.');
  fresh.forEach(wo => props.setProperty('notified_' + wo.tn, '1'));
}

// ── Helpers ───────────────────────────────────────────────────────────────
function parseDate_(s) {
  const m = String(s || '').match(/(\d{1,2})\/(\d{1,2})\/(\d{4})/);
  return m ? new Date(+m[3], +m[1] - 1, +m[2]) : null;
}
function addDays_(d, n) { const x = new Date(d); x.setDate(x.getDate() + n); return x; }
function fmt_(d) { return Utilities.formatDate(d, Session.getScriptTimeZone(), 'MM/dd/yyyy'); }
