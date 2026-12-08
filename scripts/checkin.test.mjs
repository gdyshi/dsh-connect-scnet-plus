#!/usr/bin/env node
/**
 * Check-in unit tests: pure scheduling rules + decryption shape, against mocks.
 * Network flow is exercised by `npm run checkin:live` (real machine only).
 */
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash, createCipheriv, randomBytes } from "node:crypto";

import {
  localDayKey,
  emptyAutoCheckinState,
  foldAttempt,
  nextDelayMs,
  isDue,
  todaySummary,
  summarizeAutoCheckin,
  checkinReadingFresh,
  isClaimedStatus,
  normalizeActivity,
  AUTO_CHECKIN_BACKOFF_MS,
  AUTO_CHECKIN_TAIL_MS
} from "../lib/checkin.js";
import { readDesktopAutoLogin } from "../lib/checkin-client.js";

let passed = 0;
function ok(label) {
  passed++;
  console.log("PASS", label);
}

const noon = new Date("2026-12-08T12:00:00").getTime();
const day = localDayKey(noon);
assert.equal(day, "2026-12-08");
ok("rules: localDayKey formats local date");

// fold: claimed/idempotent rows land in doneAccounts
let st = foldAttempt(emptyAutoCheckinState(day), [
  { accountId: "scnet", status: "claimed", message: "claimed: 每日领取" }
], noon);
assert.deepEqual(st.doneAccounts, ["scnet"]);
assert.equal(st.day, day);
ok("rules: claimed row folds into doneAccounts");

// fold: restart with prior done stays done, failure recorded
const failed = foldAttempt(st, [{ accountId: "scnet", status: "failed", message: "boom" }], noon + 40_000);
assert.deepEqual(failed.doneAccounts, ["scnet"]); // prevDone wins
assert.equal(failed.lastError, null); // done accounts are never re-failed
ok("rules: prior done survives a later failed pass");

// backoff ladder: first failure → wait 30s, second → 60s
const s1 = foldAttempt(emptyAutoCheckinState(day), [{ accountId: "a", status: "failed", message: "x" }], noon);
assert.equal(nextDelayMs(s1, 1, noon + 10_000), AUTO_CHECKIN_BACKOFF_MS[0] - 10_000);
assert.equal(nextDelayMs(s1, 1, noon + 30_000), 0);
const s2 = foldAttempt(s1, [
  { accountId: "a", status: "failed", message: "x" },
  { accountId: "a", status: "failed", message: "x" }
], noon + 30_000);
assert.equal(nextDelayMs(s2, 1, noon + 90_000), 0); // since=60s ≥ BACKOFF[1]
assert.equal(nextDelayMs(s2, 1, noon + 40_000), AUTO_CHECKIN_BACKOFF_MS[1] - 10_000);
ok("rules: backoff ladder advances with failures");

// tail: after ladder exhausted, fixed tail cadence
const sMany = foldAttempt(s2, [{ accountId: "a", status: "failed", message: "x" }], noon + 60_000);
const sTail = foldAttempt(sMany, [{ accountId: "a", status: "failed", message: "x" }], noon + 120_000);
const late = noon + AUTO_CHECKIN_BACKOFF_MS.reduce((a, b) => a + b, 0) + 120_000 + 1;
assert.equal(nextDelayMs(sTail, 1, late), 0);
ok("rules: tail cadence applies once ladder is exhausted");

// nothing pending → undefined (day complete)
assert.equal(nextDelayMs(st, 0, noon), undefined);
assert.equal(isDue(st, 0, noon), false);
assert.equal(isDue(s1, 1, noon + 30_000), true);
ok("rules: pending=0 stops scheduling; isDue honours the ladder");

// new local day resets
const nextDay = foldAttempt(st, [{ accountId: "scnet", status: "failed", message: "x" }], noon + 24 * 3600_000);
assert.equal(nextDay.day, "2026-12-09");
assert.deepEqual(nextDay.doneAccounts, []);
// scheduler sees yesterday's persisted state on the new day → attempt immediately
assert.equal(nextDelayMs(st, 1, noon + 24 * 3600_000), 0);
ok("rules: local day cut resets done + schedules immediately");

// summaries
assert.deepEqual(todaySummary(st, noon), { ...summarizeAutoCheckin(st) });
assert.equal(todaySummary(emptyAutoCheckinState("2026-12-07"), noon), undefined);
ok("rules: todaySummary undefined for stale day");

// reading freshness
assert.equal(checkinReadingFresh(noon - 1000, noon), true);
assert.equal(checkinReadingFresh(noon - 7 * 3600_000, noon), false);
assert.equal(checkinReadingFresh(noon - 1000, noon + 24 * 3600_000), false);
ok("rules: reading freshness = TTL AND same local day");

// status 20 = claimed
assert.equal(isClaimedStatus(20), true);
assert.equal(isClaimedStatus(0), false);
assert.equal(isClaimedStatus(null), false);
assert.equal(isClaimedStatus("20"), false);
ok("rules: only numeric status 20 counts as claimed");

// normalizeActivity
assert.deepEqual(
  normalizeActivity({ marketActivityId: "8pL1aTrZ", activityName: "客户端每日领取Token活动", activityGoals: "每日免费领 3000 万 Tokens", eligible: true, endTime: "2026-12-31 23:59:59" }),
  { id: "8pL1aTrZ", name: "客户端每日领取Token活动", goal: "每日免费领 3000 万 Tokens", eligible: true, endTime: "2026-12-31 23:59:59" }
);
assert.equal(normalizeActivity({ marketActivityId: "" }), null);
assert.equal(normalizeActivity(null), null);
ok("rules: normalizeActivity keeps well-formed rows only");

// desktopAutoLogin decryption round-trip (same AES-256-GCM shape the client uses)
const dir = mkdtempSync(join(tmpdir(), "scnet-checkin-"));
const baseUrl = "https://www.scnet.cn";
const userId = "11886044772";
const key = createHash("sha256").update(JSON.stringify(["local-v1:", baseUrl, userId])).digest();
const iv = randomBytes(12);
const cipher = createCipheriv("aes-256-gcm", key, iv);
const ct = Buffer.concat([cipher.update(JSON.stringify({ username: "tester", password: "pw" }), "utf8"), cipher.final()]);
const encrypted = "local-v1:" + Buffer.concat([iv, cipher.getAuthTag(), ct]).toString("base64");
const cfgPath = join(dir, "config.json");
writeFileSync(cfgPath, JSON.stringify({ desktopAutoLogin: { baseUrl, userId, encrypted } }));
const cred = readDesktopAutoLogin(cfgPath);
assert.equal(cred.username, "tester");
assert.equal(cred.password, "pw");
assert.equal(cred.baseUrl, baseUrl);
assert.throws(() => readDesktopAutoLogin(join(dir, "missing.json")));
ok("client: desktopAutoLogin decrypt round-trips (and throws on missing config)");

console.log(`\n${passed} checks passed`);
