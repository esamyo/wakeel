/**
 * Wakeel — one-off watcher that closes a deployment gap.
 *
 *   node ledger-watch.mjs <job_id> [--ledger <file>]
 *
 * A job runner that was already running before the metrics feature was
 * deployed still has the old code in memory. This watcher waits for that job's
 * meta.json to become terminal, then appends its ledger row with the same
 * idempotent, privacy-safe helper. It exits on its own and is safe to run for
 * any job (a duplicate is ignored).
 */
import fs from 'node:fs';
import path from 'node:path';
import { jobPaths, readJson } from './job-lib.mjs';
import { LEDGER_PATH, TERMINAL_STATUSES, appendLedgerSafe } from './ledger.mjs';

const jobId = String(process.argv[2] || '').trim();
if (!jobId || !/^[A-Za-z0-9._-]{4,80}$/.test(jobId)) {
  process.stderr.write('[ledger-watch] invalid job id\n');
  process.exit(2);
}
const ledgerIndex = process.argv.indexOf('--ledger');
const ledgerPath =
  ledgerIndex !== -1 && process.argv[ledgerIndex + 1] ? path.resolve(process.argv[ledgerIndex + 1]) : LEDGER_PATH;

const paths = jobPaths(jobId);
const deadline = Date.now() + 6 * 60 * 60 * 1000;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

while (Date.now() < deadline) {
  const meta = readJson(paths.meta, null);
  if (meta && TERMINAL_STATUSES.has(String(meta.status))) {
    appendLedgerSafe(jobId, meta, { ledgerPath });
    process.exit(0);
  }
  await sleep(2000);
}
process.exit(0);
