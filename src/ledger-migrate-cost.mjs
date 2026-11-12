/**
 * Wakeel — one-time safe migration of ledger.csv to the current layout.
 *
 *   node ledger-migrate-cost.mjs [--ledger <file>] [--backup <file>] [--jobs-root <dir>]
 *
 * Defaults: the configured ledger, `<ledger folder>\backup\ledger-before-migration.csv`,
 * and the configured jobs root. The old file is copied before any rewrite;
 * an existing backup is never overwritten. Running it twice is a no-op.
 */
import path from 'node:path';
import { JOBS_ROOT } from './job-lib.mjs';
import { LEDGER_PATH, migrateLedgerCosts } from './ledger.mjs';

function option(name, fallback) {
  const index = process.argv.indexOf(name);
  if (index === -1) return fallback;
  const value = process.argv[index + 1];
  return value && !value.startsWith('--') ? path.resolve(value) : fallback;
}

const ledgerPath = option('--ledger', LEDGER_PATH);
const backupPath = option(
  '--backup',
  path.join(path.dirname(ledgerPath), 'backup', 'ledger-before-migration.csv'),
);
const jobsRoot = option('--jobs-root', JOBS_ROOT);

try {
  const summary = migrateLedgerCosts({ ledgerPath, backupPath, jobsRoot });
  process.stdout.write(JSON.stringify(summary, null, 2) + '\n');
} catch (error) {
  process.stderr.write(`[ledger-migrate-cost] ${error && error.message ? error.message : String(error)}\n`);
  process.exitCode = 1;
}
