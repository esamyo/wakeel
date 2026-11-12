/**
 * Wakeel — one-time safe migration of an older ledger.csv to the current layout.
 *
 *   node ledger-migrate-resume.mjs [--ledger <file>] [--backup <file>]
 *
 * Copies the ledger to `<ledger folder>\backup\ledger-before-migration.csv`
 * (an existing backup is never overwritten), then rewrites the header and
 * preserves every row. Running it twice is a no-op.
 */
import path from 'node:path';
import { LEDGER_PATH, migrateLedgerResumeColumn } from './ledger.mjs';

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

try {
  const summary = migrateLedgerResumeColumn({ ledgerPath, backupPath });
  process.stdout.write(JSON.stringify(summary, null, 2) + '\n');
} catch (error) {
  process.stderr.write(`[ledger-migrate-resume] ${error && error.message ? error.message : String(error)}\n`);
  process.exitCode = 1;
}
