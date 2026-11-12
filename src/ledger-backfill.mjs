/**
 * Wakeel — manual ledger backfill.
 *
 *   node ledger-backfill.mjs [--jobs-root <dir>] [--ledger <file>]
 *
 * Reads only meta.json (plus tool_call counts from stdout.log) and appends one
 * privacy-safe row per finished job. Running jobs are skipped: their runner
 * writes the row when they actually end. Test/scratch folders are ignored.
 * Idempotent: running it twice adds nothing the second time.
 */
import path from 'node:path';
import { JOBS_ROOT } from './job-lib.mjs';
import { LEDGER_PATH, syncLedgerFromJobs } from './ledger.mjs';

function option(name, fallback) {
  const index = process.argv.indexOf(name);
  if (index === -1) return fallback;
  const value = process.argv[index + 1];
  return value && !value.startsWith('--') ? path.resolve(value) : fallback;
}

const jobsRoot = option('--jobs-root', JOBS_ROOT);
const ledgerPath = option('--ledger', LEDGER_PATH);

try {
  const summary = syncLedgerFromJobs({ jobsRoot, ledgerPath });
  process.stdout.write(JSON.stringify(summary, null, 2) + '\n');
} catch (error) {
  process.stderr.write(`[ledger-backfill] ${error && error.message ? error.message : String(error)}\n`);
  process.exitCode = 1;
}
