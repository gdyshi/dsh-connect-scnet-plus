#!/usr/bin/env node
/**
 * dsh-connect-scnet-plus CLI.
 *  (no args)            — doctor: prints the diagnostic document as JSON
 *  checkin [--dry-run]  — run one daily check-in pass (活动福利每日领取), prints JSON
 *                         Add --dry-run to read claim status without claiming.
 */
import { runDoctor } from "./doctor.js";

const arg = process.argv[2];

if (arg === "checkin") {
  const { runCheckin } = await import("./checkin-client.js");
  const dryRun = process.argv.includes("--dry-run");
  try {
    const result = await runCheckin({ claim: !dryRun });
    console.log(JSON.stringify({ ok: true, dryRun, ...result }, null, 2));
    process.exit(result.summary.complete || dryRun ? 0 : 1);
  } catch (err) {
    console.error(JSON.stringify({ ok: false, error: err.message }, null, 2));
    process.exit(1);
  }
}

const report = await runDoctor();
console.log(JSON.stringify(report, null, 2));
process.exit(report.ok ? 0 : 1);
