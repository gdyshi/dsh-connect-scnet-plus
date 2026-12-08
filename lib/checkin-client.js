/**
 * Daily check-in — network side.
 *
 * Protocol (reverse-engineered from the SCNet desktop client 4.2.x):
 *  1. Credentials: the client stores its saved login encrypted (AES-256-GCM) at
 *     %APPDATA%/scnet-client/config.json → key "desktopAutoLogin".
 *     key = sha256(JSON.stringify(["local-v1:", baseUrl, userId])),
 *     blob = base64( iv[12] | authTag[16] | ciphertext ), plaintext = {username,password}.
 *  2. Session: POST {base}/ac/api/auth/loginDesktopClient.action
 *     (x-www-form-urlencoded username/password) → sets the session cookie
 *     `Token=<uuid>` and returns data.token (JWT, unused by the market gateway).
 *  3. List activities: POST {base}/acx/operation/market/activity/published/list
 *     body {activityType:"clientActivity", status:"enable", page:1, size:20, ...}.
 *  4. Claim status: POST {base}/acx/market/coupon/redeem-status {activityCode}
 *     → data.status; 20 = already claimed today (idempotence source of truth).
 *  5. Claim: POST {base}/acx/market/coupon/claim-and-redeem {activityCode}.
 *
 * The gateway does NOT accept the client JWT — only the `Token` session cookie.
 */

import { createHash, createDecipheriv } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { homedir } from "node:os";

import {
  emptyAutoCheckinState,
  foldAttempt,
  isClaimedStatus,
  localDayKey,
  normalizeActivity
} from "./checkin.js";

const DEFAULT_CONFIG_PATH = join(process.env.APPDATA || join(homedir(), "AppData", "Roaming"), "scnet-client", "config.json");
export const DEFAULT_STATE_PATH = join(homedir(), ".dsh-connect-scnet-plus", "checkin-state.json");
const CLIENT_VERSION = "4.2.3";
const CLIENT_SOURCE = "Electron";

/** Decrypt the client's saved auto-login credential. Returns {username,password,baseUrl,userId}. */
export function readDesktopAutoLogin(configPath = DEFAULT_CONFIG_PATH) {
  const raw = JSON.parse(readFileSync(configPath, "utf8"));
  const stored = raw?.desktopAutoLogin;
  if (!stored || typeof stored.encrypted !== "string" || !stored.encrypted.startsWith("local-v1:")) {
    throw new Error("scnet-client config.json has no usable desktopAutoLogin entry");
  }
  const key = createHash("sha256").update(JSON.stringify(["local-v1:", stored.baseUrl, stored.userId])).digest();
  const blob = Buffer.from(stored.encrypted.slice("local-v1:".length), "base64");
  if (blob.length <= 28) throw new Error("desktopAutoLogin blob too short");
  const decipher = createDecipheriv("aes-256-gcm", key, blob.subarray(0, 12));
  decipher.setAuthTag(blob.subarray(12, 28));
  const cred = JSON.parse(Buffer.concat([decipher.update(blob.subarray(28)), decipher.final()]).toString("utf8"));
  if (typeof cred?.username !== "string" || typeof cred?.password !== "string") {
    throw new Error("desktopAutoLogin decrypt did not yield username/password");
  }
  return { username: cred.username, password: cred.password, baseUrl: stored.baseUrl, userId: stored.userId };
}

async function acxPost(url, body, cookie) {
  const res = await fetch(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      cookie,
      source: CLIENT_SOURCE,
      version: CLIENT_VERSION
    },
    body: JSON.stringify(body)
  });
  const json = await res.json().catch(() => null);
  if (!res.ok || !json || !["0", "200"].includes(String(json.code))) {
    throw new Error(`scnet checkin: ${url} → ${res.status} ${json?.code ?? ""} ${json?.msg ?? ""}`.trim());
  }
  return json.data;
}

/** Login and return the session cookie string. */
export async function loginSession({ username, password, baseUrl }) {
  const res = await fetch(new URL("/ac/api/auth/loginDesktopClient.action", baseUrl), {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ username, password }).toString()
  });
  const json = await res.json().catch(() => null);
  if (!res.ok || String(json?.code) !== "0") {
    throw new Error(`scnet checkin: login failed ${res.status} ${json?.msg ?? ""}`.trim());
  }
  const cookies = res.headers
    .getSetCookie()
    .map((c) => c.split(";")[0])
    .filter((c) => c.includes("="));
  return cookies.join("; ");
}

/** List today's claimable client activities (normalized). */
export async function listClientActivities(baseUrl, cookie) {
  const data = await acxPost(
    new URL("/acx/operation/market/activity/published/list", baseUrl).href,
    { activityName: "", activityType: "clientActivity", createBy: "", endTime: "", page: 1, size: 20, startTime: "", status: "enable", timeType: "activityTime" },
    cookie
  );
  return (Array.isArray(data?.records) ? data.records : []).map(normalizeActivity).filter(Boolean);
}

/** Claim status for one activity code. Returns the numeric status (20 = claimed). */
export async function getRedeemStatus(baseUrl, cookie, activityCode) {
  const data = await acxPost(new URL("/acx/market/coupon/redeem-status", baseUrl).href, { activityCode }, cookie);
  return data?.activityStatusList?.[0]?.status ?? data?.status;
}

/** Claim one activity. Returns the status payload. */
export async function claimActivity(baseUrl, cookie, activityCode) {
  return acxPost(new URL("/acx/market/coupon/claim-and-redeem", baseUrl).href, { activityCode }, cookie);
}

function readState(statePath) {
  try {
    return JSON.parse(readFileSync(statePath, "utf8"));
  } catch {
    return null;
  }
}

function writeState(statePath, state) {
  mkdirSync(dirname(statePath), { recursive: true });
  writeFileSync(statePath, `${JSON.stringify(state, null, 2)}\n`);
}

/**
 * Run one check-in pass:
 *  - skips immediately when today's state already shows done;
 *  - otherwise asks the server for the authoritative status (status 20 counts as
 *    done, so re-claims and restarts are always idempotent);
 *  - claims when unclaimed, folds the result into the persisted state.
 *
 * Returns { state, summary, rows }.
 */
export async function runCheckin({ configPath = DEFAULT_CONFIG_PATH, statePath = DEFAULT_STATE_PATH, nowMs = Date.now(), claim = true } = {}) {
  const state = readState(statePath) ?? emptyAutoCheckinState(localDayKey(nowMs));
  const accountId = "scnet";
  const rows = [];

  if (state.day === localDayKey(nowMs) && state.doneAccounts.includes(accountId)) {
    rows.push({ accountId, status: "already", message: "already claimed (local state)" });
    return { state, summary: { done: 1, scope: 1, complete: true, skipped: true }, rows };
  }

  const cred = readDesktopAutoLogin(configPath);
  const cookie = await loginSession(cred);
  const activities = await listClientActivities(cred.baseUrl, cookie);

  for (const activity of activities) {
    if (!activity.eligible) {
      rows.push({ accountId, status: "skipped", message: `not eligible: ${activity.name}` });
      continue;
    }
    const status = await getRedeemStatus(cred.baseUrl, cookie, activity.id);
    if (isClaimedStatus(status)) {
      rows.push({ accountId, status: "already", message: `already claimed: ${activity.name}` });
      continue;
    }
    if (!claim) {
      rows.push({ accountId, status: "skipped", message: `claimable (dry-run): ${activity.name}` });
      continue;
    }
    try {
      await claimActivity(cred.baseUrl, cookie, activity.id);
      rows.push({ accountId, status: "claimed", message: `claimed: ${activity.name}` });
    } catch (err) {
      rows.push({ accountId, status: "failed", message: err.message });
    }
  }

  const next = rows.some((r) => r.status === "claimed" || r.status === "already")
    ? foldAttempt(state, rows, nowMs)
    : foldAttempt(state, rows, nowMs);
  writeState(statePath, next);
  const summary = {
    done: next.doneAccounts.length,
    scope: next.scopeSize,
    complete: next.doneAccounts.length >= next.scopeSize,
    failures: next.failures.length,
    lastError: next.lastError ?? null
  };
  return { state: next, summary, rows };
}
