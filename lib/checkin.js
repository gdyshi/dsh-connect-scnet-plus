/**
 * Daily check-in (活动福利 · 每日免费领 3000 万 Tokens) — pure scheduling rules.
 *
 * Ported from the WorkBuddy auto-checkin design (dingminhua/dsh-connect-workbuddy
 * src/auto-checkin.ts): opt-in claiming, idempotent status-first check-in, fixed
 * backoff ladder, a tail interval once the ladder runs out, local-day cut-off and
 * a persisted state object that survives restarts.
 *
 * No network I/O here — the network side lives in checkin-client.js.
 */

/** Backoff ladder between attempts, in ms. */
export const AUTO_CHECKIN_BACKOFF_MS = [30_000, 60_000, 120_000, 300_000, 900_000];
/** After the ladder is exhausted, retry at this fixed cadence until the day ends. */
export const AUTO_CHECKIN_TAIL_MS = 30 * 60_000;
/** Freshness window for a "already checked in today" reading, in ms. */
export const AUTO_CHECKIN_READING_TTL_MS = 6 * 60 * 60_000;

/**
 * Local (timezone-aware) day key: YYYY-MM-DD.
 * Deliberately local — the day cut follows the user's clock, like the client's own
 * `checkedDay` guard.
 */
export function localDayKey(nowMs = Date.now()) {
  const d = new Date(nowMs);
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

export const AUTO_CHECKIN_SCOPE_SIZE = 1; // single SCNet account per machine

/** Shape of the persisted state. */
export function emptyAutoCheckinState(day = localDayKey()) {
  return {
    day,
    doneAccounts: [],
    scopeSize: AUTO_CHECKIN_SCOPE_SIZE,
    failures: [],
    lastAttemptAtMs: null,
    lastError: null
  };
}

/**
 * Fold one attempt (a serial pass over the account rows) into the state.
 * rows: [{ accountId, status: 'claimed' | 'already' | 'failed' | 'skipped', message }]
 */
export function foldAttempt(prev, rows, nowMs = Date.now(), scopeSize = AUTO_CHECKIN_SCOPE_SIZE) {
  const state = {
    ...emptyAutoCheckinState(localDayKey(nowMs)),
    scopeSize
  };
  const prevDone = prev && prev.day === state.day ? new Set(prev.doneAccounts) : new Set();
  for (const row of rows) {
    if (row.status === "claimed" || row.status === "already" || prevDone.has(row.accountId)) {
      state.doneAccounts.push(row.accountId);
    } else if (row.status === "failed") {
      state.failures.push({ accountId: row.accountId, message: row.message ?? "failed" });
      state.lastError = row.message ?? "failed";
    }
  }
  state.lastAttemptAtMs = nowMs;
  return state;
}

/** Delay before the next attempt, or undefined when there is nothing pending. */
export function nextDelayMs(state, pending, nowMs = Date.now()) {
  if (!(pending > 0)) return undefined;
  if (state.day !== localDayKey(nowMs)) return 0; // new local day → go now
  const since = state.lastAttemptAtMs == null ? Infinity : nowMs - state.lastAttemptAtMs;
  const idx = state.failures.length ? Math.min(state.failures.length - 1, AUTO_CHECKIN_BACKOFF_MS.length - 1) : 0;
  for (let i = idx; i < AUTO_CHECKIN_BACKOFF_MS.length; i++) {
    if (since >= AUTO_CHECKIN_BACKOFF_MS[i]) return 0;
  }
  if (since >= AUTO_CHECKIN_TAIL_MS) return 0;
  // not yet due: return remaining wait (ladder step that still applies, else tail)
  for (let i = idx; i < AUTO_CHECKIN_BACKOFF_MS.length; i++) {
    if (since < AUTO_CHECKIN_BACKOFF_MS[i]) return AUTO_CHECKIN_BACKOFF_MS[i] - since;
  }
  return AUTO_CHECKIN_TAIL_MS - since;
}

/** Is an attempt due right now? */
export function isDue(state, pending, nowMs = Date.now()) {
  const delay = nextDelayMs(state, pending, nowMs);
  return delay !== undefined && delay === 0;
}

export function summarizeAutoCheckin(state) {
  return {
    day: state.day,
    done: state.doneAccounts.length,
    scope: state.scopeSize,
    failures: state.failures.length,
    lastError: state.lastError ?? null,
    complete: state.doneAccounts.length >= state.scopeSize
  };
}

/** Today's human summary, or undefined when the state is from another day. */
export function todaySummary(state, nowMs = Date.now()) {
  if (!state || state.day !== localDayKey(nowMs)) return undefined;
  return summarizeAutoCheckin(state);
}

/** A status reading is usable only within TTL and on the same local day. */
export function checkinReadingFresh(atMs, nowMs = Date.now(), ttlMs = AUTO_CHECKIN_READING_TTL_MS) {
  return atMs != null && nowMs - atMs <= ttlMs && localDayKey(atMs) === localDayKey(nowMs);
}

/**
 * Server-side claim status. Mirrors the client: status === 20 means already
 * claimed/redeemed (领取成功). Anything else is unclaimed.
 */
export function isClaimedStatus(status) {
  return status === 20;
}

/** Normalize one activity row from /operation/market/activity/published/list. */
export function normalizeActivity(row) {
  if (!row || typeof row !== "object") return null;
  const id = row.marketActivityId;
  if (typeof id !== "string" || !id) return null;
  return {
    id,
    name: typeof row.activityName === "string" ? row.activityName : "",
    goal: typeof row.activityGoals === "string" ? row.activityGoals : "",
    eligible: row.eligible === true,
    endTime: typeof row.endTime === "string" ? row.endTime : null
  };
}
