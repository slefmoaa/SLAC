// scripts/fetch-bill-status.mjs
//
// Reads tracked-bills.json (curated list of {state, bill_number, ...}),
// fetches current status for each from the LegiScan API, and writes
// bills.json with merged status + the original metadata (label,
// category, chapter, summary, priority, advocacy_url).
//
// Requires env var LEGISCAN_API_KEY (set as a GitHub Actions secret).
//
// LegiScan API docs: https://legiscan.com/gaits/documentation/legiscan

import fs from "fs/promises";
import path from "path";
import { pathToFileURL } from "url";

// Read lazily so importing this module (e.g. from unit tests) doesn't exit.
const getApiKey = () => process.env.LEGISCAN_API_KEY;

const BASE_URL = "https://api.legiscan.com/";
const TRACKED_BILLS_FILE = "tracked-bills.json";
const OUTPUT_FILE = "bills.json";

async function legiscanGet(op, params, retries = 3) {
  const url = new URL(BASE_URL);
  url.searchParams.set("key", getApiKey());
  url.searchParams.set("op", op);
  for (const [k, v] of Object.entries(params)) {
    url.searchParams.set(k, v);
  }

  let lastErr;
  for (let attempt = 1; attempt <= retries; attempt++) {
    try {
      const res = await fetch(url.toString());
      if (!res.ok) {
        throw new Error(`LegiScan API error for op=${op}: ${res.status} ${res.statusText}`);
      }
      const data = await res.json();
      if (data.status !== "OK") {
        throw new Error(`LegiScan API returned non-OK status for op=${op}: ${JSON.stringify(data)}`);
      }
      return data;
    } catch (err) {
      lastErr = err;
      if (attempt < retries) {
        const delay = attempt * 2000; // 2s, 4s, ...
        console.warn(`  Attempt ${attempt}/${retries} failed for op=${op} (${err.message}). Retrying in ${delay}ms...`);
        await new Promise((r) => setTimeout(r, delay));
      }
    }
  }
  throw lastErr;
}

// Session resolution. The helpers below build a map of normalized
// bill_number -> bill_id for a given state's resolved session, via
// getSessionList + getMasterListRaw. The resolved session also tells us
// whether that session has formally adjourned (sine_die), which LegiScan
// reports as a first-class field on the session object — this is what
// lets us catch bills that die by inaction (no floor vote before
// adjournment) even though LegiScan may not have re-coded their numeric
// `status` to 6 ("Failed / Dead") yet. See "Bill status vs. session
// adjournment" note below simplifyBill().
// ---------------------------------------------------------------------------
// Session selection
// ---------------------------------------------------------------------------
//
// LegiScan's getSessionList returns sessions newest-first, and it lists an
// upcoming biennium's session (e.g. "2027-2028 Regular Session") before that
// biennium has even begun. The original filter only checked
// `s.year_end >= currentYear`, so once the future session appeared it matched
// first, getMasterListRaw returned an empty list, and every tracked bill was
// written as "Not found".
//
// The default now requires the session to actually cover the current year
// (`year_start <= currentYear && year_end >= currentYear`), so it can never
// jump ahead to a future session.
//
// Because a biennium's bills stay the bills of record after the biennium ends
// (until the next session's bills are introduced), each tracked bill may also
// pin its own session in tracked-bills.json with either:
//   "session_id": <LegiScan session_id>
// or
//   "session_year_start": 2025, "session_year_end": 2026
// A pin always wins over the default, so e.g. 2025-2026 bills keep showing
// their final closeout statuses after Jan 1, 2027.
function sessionHasPin(entry) {
  if (!entry) return false;
  if (entry.session_id !== undefined && entry.session_id !== null && entry.session_id !== "") return true;
  return (
    entry.session_year_start !== undefined &&
    entry.session_year_start !== null &&
    entry.session_year_start !== ""
  );
}

function selectSession(sessions, entry = {}, currentYear = new Date().getFullYear()) {
  const list = Array.isArray(sessions) ? sessions : [];
  const isRegular = (s) => s.session_tag === "Regular Session" && !s.special;
  const ys = (s) => Number(s.year_start);
  const ye = (s) => Number(s.year_end);

  // 1. Explicit LegiScan session_id pin
  if (entry && entry.session_id !== undefined && entry.session_id !== null && entry.session_id !== "") {
    const pinned = list.find((s) => Number(s.session_id) === Number(entry.session_id));
    if (pinned) return pinned;
    // Not in the list (e.g. very old session): still use the id directly.
    // sine_die is unknown in that case, so treat it as not adjourned.
    return {
      session_id: Number(entry.session_id),
      session_name: `session id ${entry.session_id}`,
      sine_die: 0,
    };
  }

  // 2. Year-range pin
  if (sessionHasPin(entry)) {
    const start = Number(entry.session_year_start);
    const end =
      entry.session_year_end !== undefined && entry.session_year_end !== null && entry.session_year_end !== ""
        ? Number(entry.session_year_end)
        : null;
    const matches = (s) => ys(s) === start && (end === null || ye(s) === end);
    const pinned =
      list.find((s) => isRegular(s) && matches(s)) ||
      list.find((s) => matches(s) && !s.special) ||
      list.find((s) => matches(s));
    if (pinned) return pinned;
    return null; // caller reports the pin could not be resolved
  }

  // 3. Default: the Regular Session that covers the current year
  const covers = (s) => ys(s) <= currentYear && ye(s) >= currentYear;
  const started = (s) => ys(s) <= currentYear;
  return (
    list.find((s) => isRegular(s) && covers(s)) ||
    list.find((s) => !s.special && covers(s)) ||
    list.find((s) => covers(s)) ||
    // Clean fallbacks that still never pick a session that hasn't started:
    // the most recent session that has begun, else (only if every listed
    // session is in the future) the oldest listed session.
    list.find((s) => isRegular(s) && started(s)) ||
    list.find((s) => started(s)) ||
    list[list.length - 1] ||
    null
  );
}

function masterListToMap(masterList) {
  const map = {};
  for (const key of Object.keys(masterList || {})) {
    if (key === "session") continue;
    const entry = masterList[key];
    if (!entry || !entry.number) continue;
    const normalized = entry.number.replace(/\s+/g, "").toUpperCase();
    map[normalized] = entry.bill_id;
  }
  return map;
}

function billKey(state, billNumber) {
  return `${(state || "").toUpperCase()}:${(billNumber || "").replace(/\s+/g, "").toUpperCase()}`;
}

// Status labels that mean "we have no real status for this bill".
const NO_STATUS_LABELS = new Set(["Not found", "Error", undefined, null, ""]);

// Zero-match safeguard: if none of a state's tracked LegiScan bills could be
// resolved this run (every one came back "Not found", or the state's session
// lookup failed), keep any previously recorded valid status from the existing
// bills.json instead of overwriting it. Previous entries that are themselves
// "Not found"/"Error" are not preserved, so a normal lookup/update proceeds.
// Mutates nothing; returns a new array plus the number of entries preserved.
function applyZeroMatchSafeguard(state, stateResults, previousByKey) {
  if (!stateResults.length) return { results: stateResults, preserved: 0 };
  const anyResolved = stateResults.some((r) => !NO_STATUS_LABELS.has(r.status_label));
  if (anyResolved) return { results: stateResults, preserved: 0 };

  let preserved = 0;
  const results = stateResults.map((r) => {
    const prev = previousByKey.get(billKey(r.state, r.bill_number));
    if (prev && !NO_STATUS_LABELS.has(prev.status_label)) {
      preserved++;
      return prev;
    }
    return r;
  });

  if (preserved > 0) {
    console.warn(
      `  [${state}] WARNING: none of the ${stateResults.length} tracked bill(s) resolved this run — preserving ${preserved} previously recorded status(es) from bills.json instead of overwriting them.`
    );
  } else {
    console.warn(
      `  [${state}] WARNING: none of the ${stateResults.length} tracked bill(s) resolved this run, and bills.json has no previously recorded valid status to preserve.`
    );
  }
  return { results, preserved };
}

async function loadPreviousBills(file = OUTPUT_FILE) {
  const byKey = new Map();
  try {
    const raw = await fs.readFile(file, "utf-8");
    const parsed = JSON.parse(raw);
    for (const b of parsed.bills || []) {
      byKey.set(billKey(b.state, b.bill_number), b);
    }
  } catch (err) {
    if (err.code !== "ENOENT") {
      console.warn(`  Could not read existing ${file} for the zero-match safeguard: ${err.message}`);
    }
  }
  return byKey;
}

// Per-run caches so multiple bills (and multiple sessions) in the same state
// don't trigger redundant LegiScan calls.
function createCaches() {
  return { sessionLists: new Map(), masterLists: new Map() };
}

async function getSessionsForState(state, caches) {
  if (!caches.sessionLists.has(state)) {
    const sessionData = await legiscanGet("getSessionList", { state });
    caches.sessionLists.set(state, sessionData.sessions || []);
  }
  return caches.sessionLists.get(state);
}

// Resolve the session for one tracked bill (honouring any per-bill pin) and
// return that session's bill_number -> bill_id map plus its sine_die flag.
async function getBillMapForEntry(state, entry, caches, currentYear = new Date().getFullYear()) {
  const sessions = await getSessionsForState(state, caches);
  const session = selectSession(sessions, entry, currentYear);

  if (!session) {
    if (sessionHasPin(entry)) {
      throw new Error(
        `Pinned session ${entry.session_id ?? `${entry.session_year_start}-${entry.session_year_end ?? ""}`} not found in LegiScan session list for state ${state}`
      );
    }
    throw new Error(`No session found for state ${state}`);
  }

  const cacheKey = `${state}:${session.session_id}`;
  if (!caches.masterLists.has(cacheKey)) {
    console.log(
      `  [${state}] Using session: ${session.session_name} (id ${session.session_id}, sine_die=${session.sine_die})${sessionHasPin(entry) ? " [pinned]" : ""}`
    );
    const masterData = await legiscanGet("getMasterListRaw", { id: session.session_id });
    caches.masterLists.set(cacheKey, {
      map: masterListToMap(masterData.masterlist || {}),
      sineDie: !!session.sine_die,
      sessionName: session.session_name,
      sessionId: session.session_id,
    });
  }

  return caches.masterLists.get(cacheKey);
}

async function fetchBillDetail(billId) {
  const data = await legiscanGet("getBill", { id: billId });
  return data.bill;
}

// LegiScan progress/status codes -> human-readable labels
const STATUS_LABELS = {
  0: "Pending",
  1: "Introduced",
  2: "Engrossed",
  3: "Enrolled",
  4: "Passed",
  5: "Vetoed",
  6: "Failed / Dead",
};

// Status codes that represent a bill still actively moving (i.e. not yet
// passed, vetoed, enrolled, or already marked dead). If the legislature's
// session has adjourned sine die while a bill is stuck in one of these
// states, the bill cannot proceed until it is reintroduced next session —
// it is functionally dead even though LegiScan hasn't recoded `status` to
// 6 yet. (3 "Enrolled" is deliberately excluded: an enrolled bill has
// already passed both chambers and is only awaiting gubernatorial action,
// which can still happen after sine die, so it is not dead.)
const NON_TERMINAL_IN_PROGRESS = new Set([0, 1, 2]);

// Status labels considered terminal — bill will be removed from bills.json
// 30 days after first reaching one of these states.
const FINAL_STATUSES = new Set(["Passed", "Vetoed", "Failed / Dead"]);
const EXPIRY_DAYS = 30;

function simplifyBill(bill, meta, sessionInfo) {
  const history = bill.history || [];
  const lastAction = history.length ? history[history.length - 1] : null;
  let statusLabel = STATUS_LABELS[bill.status] || "Unknown";
  let statusNote = null;

  // Bill status vs. session adjournment
  // --------------------------------------
  // LegiScan's numeric `status` code only changes when LegiScan's editors
  // (or the state's own data feed) explicitly recode a bill. Bills that
  // die quietly by inaction — never getting a committee hearing or floor
  // vote before the legislature adjourns sine die — often keep a stale
  // "Introduced"/"Engrossed" status code for a long time after they are,
  // in practice, dead for the biennium. `getSessionList` exposes a
  // `sine_die` flag on the session itself, so we use that (rather than
  // trying to scrape/parse LegiScan's free-text status descriptions,
  // which aren't part of the structured API response) to catch this case
  // and correct the label ourselves.
  if (sessionInfo?.sineDie && NON_TERMINAL_IN_PROGRESS.has(bill.status)) {
    statusNote = `Session adjourned sine die with bill still at "${statusLabel}" — treated as dead; must be reintroduced next session.`;
    console.log(`  [${meta.state}] ${bill.bill_number} — ${statusNote}`);
    statusLabel = "Failed / Dead";
  }

  // Stamp final_date the first time a bill reaches a terminal status.
  // Once set, never overwrite it — the 30-day expiry clock starts here.
  let finalDate = meta.final_date || null;
  if (FINAL_STATUSES.has(statusLabel) && !finalDate) {
    finalDate = new Date().toISOString().slice(0, 10); // YYYY-MM-DD
    console.log(`  [${meta.state}] ${bill.bill_number} reached final status "${statusLabel}" — stamping final_date ${finalDate}`);
  }

  return {
    state: meta.state,
    bill_number: bill.bill_number,
    label: meta.label || null,
    category: meta.category || null,
    chapter: meta.chapter || null,
    summary: meta.summary || bill.description || null,
    priority: !!meta.priority,
    badges: meta.badges || [],
    advocacy_url: meta.advocacy_url || null,
    template_url: meta.template_url || null,
    chamber_target: meta.chamber_target || 'both',
    position: meta.position || 'support',
    position_notes: meta.position_notes || '',
    email_subject: meta.email_subject || null,
    email_template: meta.email_template || null,
    title: bill.title,
    status: bill.status,
    status_label: statusLabel,
    status_note: statusNote,
    last_action_date: lastAction ? lastAction.date : null,
    last_action: lastAction ? lastAction.action : null,
    committee: bill.committee ? bill.committee.name : null,
    // Prefer the live LegiScan/state link, but fall back to the curated
    // bill_url from tracked-bills.json if the API ever returns one blank.
    state_link: bill.state_link || meta.bill_url || null,
    legiscan_url: bill.url || meta.bill_url || null,
    final_date: finalDate,
    updated: new Date().toISOString(),
  };
}

function errorEntry(state, entry, statusLabel, errorMsg) {
  return {
    state,
    bill_number: entry.bill_number,
    label: entry.label || null,
    category: entry.category || null,
    chapter: entry.chapter || null,
    summary: entry.summary || null,
    priority: !!entry.priority,
    badges: entry.badges || [],
    advocacy_url: entry.advocacy_url || null,
    template_url: entry.template_url || null,
    chamber_target: entry.chamber_target || 'both',
    email_subject: entry.email_subject || null,
    email_template: entry.email_template || null,
    status_label: statusLabel,
    status_note: null,
    // Hardwired fallback link — even when the LegiScan API call fails
    // (rate limit, outage, session lookup error), users can still read
    // the bill text via the manually-curated bill_url.
    state_link: entry.bill_url || null,
    legiscan_url: entry.bill_url || null,
    error: errorMsg,
    updated: new Date().toISOString(),
  };
}

// Passes a curated entry straight through to bills.json with no LegiScan
// call at all. Used for advocacy "campaigns" that aren't an introduced
// bill LegiScan can look up — e.g. asking legislators to introduce a
// resolution. These never reach a FINAL_STATUSES status and have no
// final_date, so they are never auto-expired; they stay listed until
// someone removes them from tracked-bills.json by hand.
function staticEntry(state, entry) {
  return {
    state,
    bill_number: entry.bill_number,
    label: entry.label || null,
    category: entry.category || null,
    chapter: entry.chapter || null,
    summary: entry.summary || null,
    priority: !!entry.priority,
    badges: entry.badges || [],
    advocacy_url: entry.advocacy_url || null,
    template_url: entry.template_url || null,
    chamber_target: entry.chamber_target || 'both',
    position: entry.position || 'support',
    position_notes: entry.position_notes || '',
    email_subject: entry.email_subject || null,
    email_template: entry.email_template || null,
    title: entry.label || null,
    status_label: entry.status_label_override || 'Ongoing',
    status_note: null,
    last_action_date: null,
    last_action: null,
    committee: null,
    state_link: entry.bill_url || null,
    legiscan_url: entry.bill_url || null,
    final_date: null,
    updated: new Date().toISOString(),
  };
}

async function main() {
  if (!getApiKey()) {
    console.error("Missing LEGISCAN_API_KEY environment variable.");
    process.exit(1);
  }

  const trackedRaw = await fs.readFile(TRACKED_BILLS_FILE, "utf-8");
  const tracked = JSON.parse(trackedRaw);
  const trackedBills = tracked.bills || [];

  // Group tracked bills by state so we only build the bill-id map once per state
  const byState = {};
  for (const entry of trackedBills) {
    const state = (entry.state || "").toUpperCase();
    if (!byState[state]) byState[state] = [];
    byState[state].push(entry);
  }

  const results = [];
  const caches = createCaches();
  // Snapshot of the existing bills.json, used only by the zero-match safeguard.
  const previousBills = await loadPreviousBills();

  for (const [state, entries] of Object.entries(byState)) {
    console.log(`Processing state: ${state || "(none — nationwide campaign)"} (${entries.length} bill(s))`);

    // Handle skip_legiscan entries (advocacy campaigns, not real
    // introduced bills — e.g. a nationwide resolution ask with no
    // state at all) before touching the LegiScan API. This matters
    // because a group made up entirely of skip_legiscan entries (like
    // an empty/blank "state") has nothing for buildBillIdMap to look
    // up, and would otherwise incorrectly turn every entry in the
    // group into an "Error" result.
    const skipEntries = entries.filter((e) => e.skip_legiscan);
    const legiscanEntries = entries.filter((e) => !e.skip_legiscan);

    for (const entry of skipEntries) {
      console.log(`  [${state || "—"}] ${entry.bill_number} — skip_legiscan=true, passing through without a LegiScan lookup`);
      results.push(staticEntry(state, entry));
    }

    if (!legiscanEntries.length) continue;

    // Each bill resolves its own session (default = the session covering the
    // current year, or the bill's optional session pin), so sine_die is
    // evaluated against the session that bill actually belongs to. Session
    // lists and master lists are cached per state / per (state, session).
    const stateResults = [];
    for (const entry of legiscanEntries) {
      let billIdMap = {};
      let sessionInfo = null;
      try {
        const built = await getBillMapForEntry(state, entry, caches);
        billIdMap = built.map;
        sessionInfo = { sineDie: built.sineDie, sessionName: built.sessionName };
      } catch (err) {
        console.error(`  [${state}] Failed to build bill ID map for ${entry.bill_number}: ${err.message}`);
        stateResults.push(errorEntry(state, entry, "Error", err.message));
        continue;
      }

      const normalized = entry.bill_number.replace(/\s+/g, "").toUpperCase();
      const billId = billIdMap[normalized];
      if (!billId) {
        console.warn(`  [${state}] Could not resolve bill_id for ${entry.bill_number}`);
        stateResults.push(errorEntry(state, entry, "Not found", null));
        continue;
      }

      try {
        console.log(`  [${state}] Fetching detail for ${entry.bill_number} (id ${billId})...`);
        const bill = await fetchBillDetail(billId);
        stateResults.push(simplifyBill(bill, entry, sessionInfo));
        await new Promise((r) => setTimeout(r, 400)); // be polite to the API
      } catch (err) {
        console.error(`  [${state}] Error fetching ${entry.bill_number}: ${err.message}`);
        stateResults.push(errorEntry(state, entry, "Error", err.message));
      }
    }

    const safeguarded = applyZeroMatchSafeguard(state, stateResults, previousBills);
    results.push(...safeguarded.results);
  }

  // Remove bills that reached a final status more than EXPIRY_DAYS ago.
  const now = Date.now();
  const activeBills = results.filter((b) => {
    if (!b.final_date) return true; // not final yet — keep
    const finalMs = new Date(b.final_date).getTime();
    const ageDays = (now - finalMs) / (1000 * 60 * 60 * 24);
    if (ageDays > EXPIRY_DAYS) {
      console.log(`  Removing ${b.state} ${b.bill_number} — final_date ${b.final_date} is ${Math.floor(ageDays)} days ago (>${EXPIRY_DAYS}-day limit)`);
      return false;
    }
    return true;
  });

  const removed = results.length - activeBills.length;
  if (removed > 0) {
    console.log(`Removed ${removed} expired bill(s) from output.`);
  }

  // Build a set of bill keys still active so we can prune tracked-bills.json
  // to match. A bill is pruned when it has been removed from activeBills —
  // i.e. its final_date is older than EXPIRY_DAYS. This stops the script
  // fetching it from LegiScan on future runs.
  const activeKeys = new Set(
    activeBills.map((b) => `${b.state.toUpperCase()}:${b.bill_number.replace(/\s+/g, "").toUpperCase()}`)
  );

  const remainingTracked = trackedBills.filter((b) => {
    const key = `${(b.state || "").toUpperCase()}:${(b.bill_number || "").replace(/\s+/g, "").toUpperCase()}`;
    if (!activeKeys.has(key)) {
      console.log(`  Pruning ${b.state} ${b.bill_number} from ${TRACKED_BILLS_FILE}`);
      return false;
    }
    return true;
  });

  // Also carry final_date back into tracked-bills.json so the expiry clock
  // survives across runs even before the bill is pruned.
  const finalDateMap = {};
  for (const b of results) {
    if (b.final_date) {
      const key = `${b.state.toUpperCase()}:${b.bill_number.replace(/\s+/g, "").toUpperCase()}`;
      finalDateMap[key] = b.final_date;
    }
  }
  for (const b of remainingTracked) {
    const key = `${(b.state || "").toUpperCase()}:${(b.bill_number || "").replace(/\s+/g, "").toUpperCase()}`;
    if (finalDateMap[key] && !b.final_date) {
      b.final_date = finalDateMap[key];
    }
  }

  const trackedPruned = remainingTracked.length < trackedBills.length;
  if (trackedPruned) {
    const updatedTracked = { ...tracked, bills: remainingTracked };
    await fs.writeFile(TRACKED_BILLS_FILE, JSON.stringify(updatedTracked, null, 2));
    console.log(`Updated ${TRACKED_BILLS_FILE}: ${remainingTracked.length} bill(s) remaining (${trackedBills.length - remainingTracked.length} pruned)`);
  } else if (Object.keys(finalDateMap).length > 0) {
    // No pruning, but final_dates may have been stamped — write back to preserve them
    const updatedTracked = { ...tracked, bills: remainingTracked };
    await fs.writeFile(TRACKED_BILLS_FILE, JSON.stringify(updatedTracked, null, 2));
    console.log(`Updated ${TRACKED_BILLS_FILE}: final_date stamped on newly finalised bill(s)`);
  }

  const output = {
    generated: new Date().toISOString(),
    bills: activeBills,
  };

  await fs.writeFile(OUTPUT_FILE, JSON.stringify(output, null, 2));
  console.log(`Wrote ${OUTPUT_FILE} with ${activeBills.length} bill(s)`);
}

// Only run when executed directly (node scripts/fetch-bill-status.mjs),
// so unit tests can import the helpers without making live API calls.
const isDirectRun =
  !!process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;

if (isDirectRun) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}

export {
  main,
  selectSession,
  sessionHasPin,
  masterListToMap,
  applyZeroMatchSafeguard,
  loadPreviousBills,
  getBillMapForEntry,
  createCaches,
  simplifyBill,
};
