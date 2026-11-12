/**
 * Wakeel — privacy-safe job metrics ledger.
 *
 * One row per finished job in a single UTF-8 (BOM) CSV file:
 *   job_id, date, category, status, minutes,
 *   input_tokens, output_tokens, cache_read_tokens, cache_write_tokens,
 *   peak, cost_local, cost_usd,
 *   tool_calls, model, review, rework_rounds, resumed_from
 *
 * `cost_local` uses the currency configured in pricing.json; the tool payload
 * names that currency explicitly. A row is built only from identifiers, dates,
 * counters and enums. Task text, titles, working directories, result text and
 * any other free-form content are never copied here.
 *
 * Every write is idempotent by job_id and guarded by a small lock file so the
 * detached job runner, the MCP server and a manual backfill cannot interleave
 * a partial CSV. A ledger failure must never change a job's status: callers
 * use appendLedgerSafe(), which only reports to stderr (or the job's
 * stderr.log) and returns.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  JOBS_ROOT,
  parseEvents,
  summarizeProgress,
  minutesBetween,
  readJson,
  safeJobId,
} from './job-lib.mjs';
import { LEDGER_PATH } from './config.mjs';
import { ledgerCostFields, round4 } from './pricing.mjs';

export { LEDGER_PATH };

/**
 * The ledger path in effect right now. Tests and alternate installs can change
 * WAKEEL_LEDGER after the module loaded; runtime calls always honour it.
 * @returns {string} absolute CSV path
 */
export function currentLedgerPath() {
  const raw = typeof process.env.WAKEEL_LEDGER === 'string' ? process.env.WAKEEL_LEDGER.trim() : '';
  return raw ? path.resolve(raw) : LEDGER_PATH;
}

/** Column order is part of the public contract; do not reorder. */
export const LEDGER_COLUMNS = [
  'job_id',
  'date',
  'category',
  'status',
  'minutes',
  'input_tokens',
  'output_tokens',
  'cache_read_tokens',
  'cache_write_tokens',
  'peak',
  'cost_local',
  'cost_usd',
  'tool_calls',
  'model',
  'review',
  'rework_rounds',
  'resumed_from',
];

/** The previous 1.5.0 layout (SAR-only cost), read by the currency migration. */
export const SAR_LEDGER_COLUMNS = [
  'job_id',
  'date',
  'category',
  'status',
  'minutes',
  'input_tokens',
  'output_tokens',
  'cache_read_tokens',
  'cache_write_tokens',
  'peak',
  'cost_sar',
  'cost_usd',
  'tool_calls',
  'model',
  'review',
  'rework_rounds',
  'resumed_from',
];

/** The previous 1.4.0 layout, read only by the resume-column migration. */
export const COST_LEDGER_COLUMNS = [
  'job_id',
  'date',
  'category',
  'status',
  'minutes',
  'input_tokens',
  'output_tokens',
  'cache_read_tokens',
  'cache_write_tokens',
  'peak',
  'cost_sar',
  'cost_usd',
  'tool_calls',
  'model',
  'review',
  'rework_rounds',
];

/** The 1.2.0 column order, read only by the one-time cost migration. */
export const LEGACY_LEDGER_COLUMNS = [
  'job_id',
  'date',
  'category',
  'status',
  'minutes',
  'input_tokens',
  'output_tokens',
  'cache_read_tokens',
  'cache_write_tokens',
  'tool_calls',
  'model',
  'review',
  'rework_rounds',
];

/** Allowed categories for dsh_start(category). */
export const CATEGORIES = ['files', 'code', 'research', 'setup', 'design', 'review', 'other'];
export const DEFAULT_CATEGORY = 'other';

/** Legacy Arabic category values are still read from old job records. */
const CATEGORY_ALIASES = Object.freeze({
  ملفات: 'files',
  كود: 'code',
  بحث: 'research',
  إعداد: 'setup',
  تصميم: 'design',
  مراجعة: 'review',
  أخرى: 'other',
});

/** Allowed human review verdicts for dsh_review. */
export const REVIEW_VERDICTS = ['accepted', 'rework', 'rejected'];

/** Legacy Arabic verdicts are still read from old job records. */
const REVIEW_ALIASES = Object.freeze({
  مقبول: 'accepted',
  أعيد: 'rework',
  مرفوض: 'rejected',
});

/** A row is written only for a genuinely finished job. `resumed` closes a run
 * that was superseded by a resume job; the successor gets its own row. */
export const TERMINAL_STATUSES = new Set(['done', 'failed', 'timeout', 'cancelled', 'resumed']);

const LOCK_STALE_MS = 30_000;
const LOCK_TIMEOUT_MS = 5_000;
const LOCK_RETRY_MS = 25;

/** Synchronous sleep, so the whole CSV transaction stays on one tick. */
function sleepSync(ms) {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch {
    const until = Date.now() + ms;
    while (Date.now() < until) {
      /* fallback busy wait */
    }
  }
}

/** Keep test/scratch jobs out of the open-source dataset. */
export function isTemporaryJobId(jobId) {
  const id = String(jobId || '').trim();
  if (!id || id.startsWith('.')) return true;
  if (/^job-guardtest-/i.test(id)) return true;
  if (/^(tmp|temp|test)[-_.]/i.test(id)) return true;
  if (/[-_.](tmp|temp)$/i.test(id)) return true;
  return false;
}

/** Normalise an optional category; unknown values become "other". */
export function normalizeCategory(value) {
  const text = typeof value === 'string' ? value.trim() : '';
  const mapped = CATEGORY_ALIASES[text] || text.toLowerCase();
  return CATEGORIES.includes(mapped) ? mapped : DEFAULT_CATEGORY;
}

/** Normalise an optional review verdict; anything else becomes empty. */
export function normalizeReview(value) {
  const text = typeof value === 'string' ? value.trim() : '';
  const mapped = REVIEW_ALIASES[text] || text.toLowerCase();
  return REVIEW_VERDICTS.includes(mapped) ? mapped : '';
}

/** A non-negative integer, or the fallback. */
function nonNegativeInt(value, fallback = 0) {
  const numeric = Number(value);
  return Number.isInteger(numeric) && numeric >= 0 ? numeric : fallback;
}

/** Numbers for token counters; missing/invalid values are 0, never NaN. */
function tokenCount(value) {
  const numeric = Number(value);
  return Number.isFinite(numeric) && numeric >= 0 ? numeric : 0;
}

/**
 * Calendar date of the job end in local time, Gregorian, YYYY-MM-DD.
 * JavaScript's Date is Gregorian regardless of the Windows display calendar.
 */
export function ledgerDate(meta) {
  const source = meta?.ended_at || meta?.created_at;
  const parsed = source ? new Date(source) : new Date();
  const date = Number.isNaN(parsed.getTime()) ? new Date() : parsed;
  const pad = (value) => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

/** Minutes as one decimal, derived from duration_seconds when possible. */
export function ledgerMinutes(meta) {
  const seconds = Number(meta?.duration_seconds);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.round((seconds / 60) * 10) / 10;
  const ended = meta?.ended_at || new Date().toISOString();
  return minutesBetween(meta?.started_at || meta?.created_at, ended);
}

/**
 * Resolve the model used by a DSH profile without reading any credential.
 * Priority: explicit env override, then the profile's cordis patch/config.
 * Returns '' when nothing is declared, so the column stays honest.
 */
export function resolveModel(profile = process.env.WAKEEL_PROFILE || 'headless') {
  const override = process.env.WAKEEL_MODEL;
  if (typeof override === 'string' && override.trim()) return override.trim();
  const dshHome = process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
  const candidates = [
    path.join(dshHome, 'profiles', profile, 'cordis.patch.yml'),
    path.join(dshHome, 'profiles', profile, 'cordis.yml'),
  ];
  for (const file of candidates) {
    try {
      const text = fs.readFileSync(file, 'utf8');
      const match = /^\s*model:\s*["']?([^\s"'#]+)/m.exec(text);
      if (match && match[1]) return match[1].trim();
    } catch {
      /* profile may not exist on a test machine */
    }
  }
  return '';
}

/** Count tool_call events in a job's stdout.log; never reads content out. */
export function countToolCalls(jobId, jobsRoot = JOBS_ROOT) {
  try {
    const stdout = path.join(jobsRoot, String(jobId), 'stdout.log');
    const parsed = parseEvents(fs.readFileSync(stdout, 'utf8'));
    return summarizeProgress(parsed.events).tool_calls;
  } catch {
    return 0;
  }
}

/**
 * Build exactly one ledger row from a finished job's meta record.
 * No title, task, cwd, path or result field is consulted.
 */
export function rowFromMeta(jobId, meta, { toolCalls, model, jobsRoot, pricing } = {}) {
  const tokens = meta?.tokens || {};
  const status = String(meta?.status || '');
  const resolvedModel = String(model ?? meta?.model ?? resolveModel());
  const cost = ledgerCostFields({
    model: resolvedModel,
    tokens,
    startedAt: meta?.started_at || meta?.created_at,
    config: pricing,
  });
  return {
    job_id: String(jobId),
    date: ledgerDate(meta),
    category: normalizeCategory(meta?.category),
    status,
    minutes: ledgerMinutes(meta),
    input_tokens: tokenCount(tokens.inputTokens),
    output_tokens: tokenCount(tokens.outputTokens),
    cache_read_tokens: tokenCount(tokens.cacheReadTokens),
    cache_write_tokens: tokenCount(tokens.cacheWriteTokens),
    peak: cost.peak,
    cost_local: cost.cost_local,
    cost_usd: cost.cost_usd,
    tool_calls:
      toolCalls !== undefined
        ? nonNegativeInt(toolCalls)
        : meta?.tool_calls !== undefined
          ? nonNegativeInt(meta.tool_calls)
          : countToolCalls(jobId, jobsRoot),
    model: resolvedModel,
    review: normalizeReview(meta?.review),
    rework_rounds: nonNegativeInt(meta?.rework_rounds),
    // Only the resumed job carries the source id; the source row stays empty.
    resumed_from: safeJobId(meta?.resumed_from) || '',
  };
}

/* ------------------------------------------------------------------- CSV I/O */

function csvCell(value) {
  const text = value === null || value === undefined ? '' : String(value);
  if (/[",\r\n]/.test(text) || /^\s|\s$/.test(text)) {
    return `"${text.replaceAll('"', '""')}"`;
  }
  return text;
}

function serializeRow(row) {
  return LEDGER_COLUMNS.map((column) => csvCell(row[column])).join(',');
}

/** Minimal RFC-4180 parser: enough for our own file, tolerant of CRLF. */
function parseCsv(text) {
  const clean = String(text || '').replace(/^\uFEFF/, '');
  const rows = [];
  let row = [];
  let field = '';
  let quoted = false;
  for (let index = 0; index < clean.length; index += 1) {
    const char = clean[index];
    if (quoted) {
      if (char === '"') {
        if (clean[index + 1] === '"') {
          field += '"';
          index += 1;
        } else {
          quoted = false;
        }
      } else {
        field += char;
      }
    } else if (char === '"') {
      quoted = true;
    } else if (char === ',') {
      row.push(field);
      field = '';
    } else if (char === '\n') {
      row.push(field.replace(/\r$/, ''));
      if (row.some((cell) => cell !== '')) rows.push(row);
      row = [];
      field = '';
    } else {
      field += char;
    }
  }
  row.push(field.replace(/\r$/, ''));
  if (row.some((cell) => cell !== '')) rows.push(row);
  return rows;
}

function assertHeader(header) {
  if (header.length !== LEDGER_COLUMNS.length || header.some((name, index) => name !== LEDGER_COLUMNS[index])) {
    throw new Error('ledger header does not match the expected columns');
  }
}

/** Read rows without taking the write lock (safe for reports and tests). */
export function readLedger(file = currentLedgerPath()) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (error) {
    if (error && error.code === 'ENOENT') return [];
    throw error;
  }
  if (!text.replace(/^\uFEFF/, '').trim()) return [];
  const matrix = parseCsv(text);
  if (matrix.length === 0) return [];
  assertHeader(matrix[0]);
  return matrix.slice(1).map((cells) => {
    const row = {};
    LEDGER_COLUMNS.forEach((column, index) => {
      row[column] = cells[index] ?? '';
    });
    return row;
  });
}

/** Keep the first row per job_id; a duplicate is never allowed to survive a write. */
function dedupeRows(rows) {
  const seen = new Set();
  const kept = [];
  for (const row of rows) {
    const id = String(row.job_id || '');
    if (!id || seen.has(id)) continue;
    seen.add(id);
    kept.push(row);
  }
  return kept;
}

function writeLedgerAtomic(file, rows) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const body =
    '\uFEFF' + [LEDGER_COLUMNS.join(','), ...rows.map(serializeRow)].join('\r\n') + '\r\n';
  const temp = path.join(
    path.dirname(file),
    `.${path.basename(file)}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`,
  );
  let fd;
  try {
    fd = fs.openSync(temp, 'w');
    fs.writeFileSync(fd, body, 'utf8');
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    fs.renameSync(temp, file);
  } catch (error) {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        /* ignore */
      }
    }
    try {
      fs.rmSync(temp, { force: true });
    } catch {
      /* ignore */
    }
    throw error;
  }
}

function acquireLock(file) {
  const lock = `${file}.lock`;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const deadline = Date.now() + LOCK_TIMEOUT_MS;
  for (;;) {
    try {
      const fd = fs.openSync(lock, 'wx');
      fs.writeSync(fd, String(process.pid));
      fs.closeSync(fd);
      return () => {
        try {
          fs.rmSync(lock, { force: true });
        } catch {
          /* ignore */
        }
      };
    } catch (error) {
      if (!error || error.code !== 'EEXIST') throw error;
      try {
        const stat = fs.statSync(lock);
        if (Date.now() - stat.mtimeMs > LOCK_STALE_MS) {
          fs.rmSync(lock, { force: true });
          continue;
        }
      } catch {
        /* the owner released it between stat and rm */
      }
      if (Date.now() >= deadline) throw new Error('ledger is busy (lock timeout)');
      sleepSync(LOCK_RETRY_MS);
    }
  }
}

/** Read-modify-write the whole CSV under one lock; write only if changed. */
function transaction(file, mutate) {
  const release = acquireLock(file);
  try {
    const before = dedupeRows(readLedger(file));
    const after = mutate(before);
    const next = dedupeRows(after);
    const changed = JSON.stringify(before) !== JSON.stringify(next) || !fs.existsSync(file);
    if (changed) writeLedgerAtomic(file, next);
    return next;
  } finally {
    release();
  }
}

/* ------------------------------------------------------- schema migration */

function readMatrix(file) {
  const text = fs.readFileSync(file, 'utf8');
  if (!text.replace(/^\uFEFF/, '').trim()) return [];
  return parseCsv(text);
}

function headerKey(header) {
  return Array.isArray(header) ? header.join(',') : '';
}

/**
 * One-time safe migration of any older ledger layout to the current one
 * (`cost_local` instead of `cost_sar`, plus `resumed_from`). The old file is
 * copied first (never overwriting an existing backup), every old cell is
 * preserved, and the result is verified after the atomic rewrite. Safe to run
 * repeatedly.
 *
 * @returns {{ok: boolean, migrated: boolean, already?: boolean, ledger_path: string,
 *            backup_path: string, rows: number, backup_created?: boolean}}
 */
export function migrateLedgerResumeColumn(options = {}) {
  return migrateLedgerCosts(options);
}

/** Make sure the ledger can accept a current row; no-op on a missing/empty file. */
export function ensureLedgerResumeColumn({ ledgerPath = currentLedgerPath(), backupPath } = {}) {
  try {
    if (!fs.existsSync(ledgerPath)) return { ok: true, migrated: false, rows: 0 };
    const matrix = readMatrix(ledgerPath);
    if (matrix.length === 0) return { ok: true, migrated: false, rows: 0 };
    const key = headerKey(matrix[0]);
    if (key === headerKey(LEDGER_COLUMNS)) return { ok: true, migrated: false, already: true, rows: matrix.length - 1 };
    if (
      key === headerKey(SAR_LEDGER_COLUMNS) ||
      key === headerKey(COST_LEDGER_COLUMNS) ||
      key === headerKey(LEGACY_LEDGER_COLUMNS)
    ) {
      return migrateLedgerCosts({ ledgerPath, backupPath });
    }
    throw new Error('ledger header does not match any known Wakeel layout');
  } catch (error) {
    return { ok: false, error: error && error.message ? error.message : String(error) };
  }
}

/* --------------------------------------------------------------- public API */

/**
 * Append one finished-job row, exactly once. Existing rows are never replaced.
 * @returns {{ok: boolean, added?: boolean, duplicate?: boolean, skipped?: string}}
 */
export function appendLedgerRow(row, file = currentLedgerPath()) {
  if (!row || !row.job_id) return { ok: false, skipped: 'missing job_id' };
  if (isTemporaryJobId(row.job_id)) return { ok: false, skipped: 'temporary job id' };
  if (!TERMINAL_STATUSES.has(String(row.status))) return { ok: false, skipped: 'non-terminal status' };
  ensureLedgerResumeColumn({ ledgerPath: file });
  let added = false;
  transaction(file, (rows) => {
    if (rows.some((existing) => String(existing.job_id) === String(row.job_id))) {
      added = false;
      return rows;
    }
    added = true;
    return [...rows, row];
  });
  return { ok: true, added, duplicate: !added };
}

/**
 * Record a finished job from its meta.json shape.
 * @returns {{ok: boolean, added?: boolean, duplicate?: boolean, skipped?: string}}
 */
export function recordJobEnd(jobId, meta, options = {}) {
  if (!meta) return { ok: false, skipped: 'no meta' };
  if (!TERMINAL_STATUSES.has(String(meta.status))) return { ok: false, skipped: 'non-terminal status' };
  if (isTemporaryJobId(jobId)) return { ok: false, skipped: 'temporary job id' };
  const row = rowFromMeta(jobId, meta, options);
  return appendLedgerRow(row, options.ledgerPath || currentLedgerPath());
}

/**
 * Never-throwing wrapper for runtime callers. A ledger problem is reported to
 * the supplied log sink (job stderr.log or process.stderr) and nothing else.
 */
export function appendLedgerSafe(jobId, meta, options = {}) {
  const log = typeof options.log === 'function' ? options.log : (message) => process.stderr.write(message);
  try {
    return recordJobEnd(jobId, meta, options);
  } catch (error) {
    try {
      log(`[ledger] ${jobId}: ledger write failed: ${error && error.message ? error.message : String(error)}\n`);
    } catch {
      /* a broken log sink must not affect the job either */
    }
    return { ok: false, error: error && error.message ? error.message : String(error) };
  }
}

/**
 * Update review + rework_rounds on one existing row, atomically.
 * @returns {{found: boolean}}
 */
export function updateLedgerReview(jobId, review, reworkRounds, file = currentLedgerPath()) {
  if (!REVIEW_VERDICTS.includes(review)) throw new Error('invalid review verdict');
  ensureLedgerResumeColumn({ ledgerPath: file });
  const rounds = nonNegativeInt(reworkRounds, 0);
  let found = false;
  transaction(file, (rows) => {
    const index = rows.findIndex((row) => String(row.job_id) === String(jobId));
    if (index === -1) return rows;
    found = true;
    const next = [...rows];
    next[index] = { ...next[index], review, rework_rounds: rounds };
    return next;
  });
  return { found };
}

/** Escape a value for the CSV (used by the backfill summary/report helpers). */
export { csvCell as escapeCsvCell };

/* ---------------------------------------------------- one-time migration */

function costTotals(rows) {
  const totals = { cost_local: 0, cost_usd: 0, peak_rows: 0, off_peak_rows: 0, empty_cost_rows: 0 };
  for (const row of rows) {
    if (row.cost_local === '' || row.cost_local === undefined || row.cost_local === null) {
      totals.empty_cost_rows += 1;
      continue;
    }
    totals.cost_local += Number(row.cost_local) || 0;
    totals.cost_usd += Number(row.cost_usd) || 0;
    if (row.peak === 'yes') totals.peak_rows += 1;
    else if (row.peak === 'no') totals.off_peak_rows += 1;
  }
  totals.cost_local = round4(totals.cost_local);
  totals.cost_usd = round4(totals.cost_usd);
  return totals;
}

function tokensFromLegacyRow(row) {
  return {
    inputTokens: row.input_tokens,
    outputTokens: row.output_tokens,
    cacheReadTokens: row.cache_read_tokens,
    cacheWriteTokens: row.cache_write_tokens,
  };
}

/**
 * One-time migration of any older ledger layout to the current one.
 *
 * Order is: read the old file -> copy it to `backupPath` (never overwriting an
 * existing backup) -> rewrite the header and price rows when needed -> atomic
 * rewrite -> read back and verify that every preserved cell is unchanged.
 *
 * A SAR-era row is not repriced: its local amount is preserved as `cost_local`
 * and the currency code is named in the README, so an old record keeps its
 * historical value. A 1.2.0 row is priced from each job's meta.json
 * (started_at, else created_at); a row whose meta.json is missing gets empty
 * peak and cost cells rather than a guess.
 *
 * Safe to call twice: a file that already has the current header is untouched.
 *
 * @returns {object} summary with row counts, backup path and local/USD totals
 */
export function migrateLedgerCosts({
  ledgerPath = currentLedgerPath(),
  backupPath,
  jobsRoot = JOBS_ROOT,
  pricing,
} = {}) {
  if (!fs.existsSync(ledgerPath)) throw new Error(`ledger not found: ${ledgerPath}`);
  const targetBackup =
    backupPath || path.join(path.dirname(ledgerPath), 'backup', 'ledger-before-migration.csv');

  const release = acquireLock(ledgerPath);
  try {
    const text = fs.readFileSync(ledgerPath, 'utf8');
    if (!text.replace(/^\uFEFF/, '').trim()) {
      return {
        ok: true,
        migrated: false,
        reason: 'empty ledger',
        ledger_path: ledgerPath,
        rows: 0,
        backup_path: targetBackup,
      };
    }
    const matrix = parseCsv(text);
    const header = matrix[0] || [];
    const key = headerKey(header);
    if (key === headerKey(LEDGER_COLUMNS)) {
      const rows = readLedger(ledgerPath);
      return {
        ok: true,
        migrated: false,
        already_migrated: true,
        ledger_path: ledgerPath,
        rows: rows.length,
        backup_path: targetBackup,
        ...costTotals(rows),
      };
    }

    // A 1.4.0 or 1.5.0 file carries `cost_sar`; rename that column to the
    // configured, currency-neutral `cost_local` and add `resumed_from` when
    // the old layout did not have it.
    if (key === headerKey(SAR_LEDGER_COLUMNS) || key === headerKey(COST_LEDGER_COLUMNS)) {
      const oldColumns = key === headerKey(SAR_LEDGER_COLUMNS) ? SAR_LEDGER_COLUMNS : COST_LEDGER_COLUMNS;
      const rows = matrix.slice(1).map((cells) =>
        Object.fromEntries(oldColumns.map((column, index) => [column, cells[index] ?? ''])),
      );
      fs.mkdirSync(path.dirname(targetBackup), { recursive: true });
      let backupCreated = false;
      if (!fs.existsSync(targetBackup)) {
        fs.copyFileSync(ledgerPath, targetBackup);
        backupCreated = true;
      }
      writeLedgerAtomic(
        ledgerPath,
        rows.map((row) => ({
          ...row,
          cost_local: row.cost_sar ?? row.cost_local ?? '',
          resumed_from: row.resumed_from ?? '',
        })),
      );
      const after = readLedger(ledgerPath);
      if (after.length !== rows.length) {
        throw new Error(`migration row count changed: ${rows.length} -> ${after.length}`);
      }
      for (let index = 0; index < rows.length; index += 1) {
        for (const column of oldColumns) {
          if (column === 'cost_sar') {
            if (String(after[index].cost_local) !== String(rows[index].cost_sar)) {
              throw new Error(`migration changed cost_sar on row ${rows[index].job_id}`);
            }
          } else if (String(after[index][column]) !== String(rows[index][column])) {
            throw new Error(`migration changed ${column} on row ${rows[index].job_id}`);
          }
        }
      }
      return {
        ok: true,
        migrated: true,
        ledger_path: ledgerPath,
        rows: after.length,
        backup_path: targetBackup,
        backup_created: backupCreated,
        ...costTotals(after),
      };
    }
    if (key !== headerKey(LEGACY_LEDGER_COLUMNS)) {
      throw new Error('ledger header does not match any known Wakeel layout');
    }

    const legacyRows = matrix.slice(1).map((cells) =>
      Object.fromEntries(LEGACY_LEDGER_COLUMNS.map((column, index) => [column, cells[index] ?? ''])),
    );

    fs.mkdirSync(path.dirname(targetBackup), { recursive: true });
    let backupCreated = false;
    if (!fs.existsSync(targetBackup)) {
      fs.copyFileSync(ledgerPath, targetBackup);
      backupCreated = true;
    }

    const migrated = legacyRows.map((row) => {
      const jobId = safeJobId(row.job_id);
      const meta = jobId ? readJson(path.join(jobsRoot, jobId, 'meta.json'), null) : null;
      const tokens = meta?.tokens || tokensFromLegacyRow(row);
      const cost = ledgerCostFields({
        model: row.model || meta?.model || '',
        tokens,
        startedAt: meta?.started_at || meta?.created_at || '',
        config: pricing,
      });
      return { ...row, ...cost, resumed_from: '' };
    });

    writeLedgerAtomic(ledgerPath, migrated);
    const after = readLedger(ledgerPath);

    if (after.length !== legacyRows.length) {
      throw new Error(`migration row count changed: ${legacyRows.length} -> ${after.length}`);
    }
    for (let index = 0; index < legacyRows.length; index += 1) {
      for (const column of LEGACY_LEDGER_COLUMNS) {
        if (String(after[index][column]) !== String(legacyRows[index][column])) {
          throw new Error(`migration changed ${column} on row ${legacyRows[index].job_id}`);
        }
      }
      if (String(after[index].resumed_from) !== '') {
        throw new Error(`migration wrote a non-empty resumed_from on ${legacyRows[index].job_id}`);
      }
    }

    return {
      ok: true,
      migrated: true,
      ledger_path: ledgerPath,
      rows: after.length,
      backup_path: targetBackup,
      backup_created: backupCreated,
      ...costTotals(after),
    };
  } finally {
    release();
  }
}

/** Backfill every finished job under a jobs root. Running jobs are skipped: the
 * runner will write them when they actually end. Test/scratch folders and
 * folders without meta.json are ignored. Existing rows are never duplicated.
 */
export function syncLedgerFromJobs({ jobsRoot = JOBS_ROOT, ledgerPath = currentLedgerPath(), model, pricing } = {}) {
  ensureLedgerResumeColumn({ ledgerPath });
  let entries = [];
  try {
    entries = fs.readdirSync(jobsRoot, { withFileTypes: true });
  } catch (error) {
    throw new Error(`cannot read jobs root: ${error && error.message ? error.message : String(error)}`);
  }

  let scanned = 0;
  let eligible = 0;
  let skipped = 0;
  const pending = [];
  // Avoid re-reading every stdout.log on each server start once rows exist.
  const alreadyRecorded = new Set(readLedger(ledgerPath).map((row) => String(row.job_id)));
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    scanned += 1;
    const jobId = entry.name;
    if (isTemporaryJobId(jobId)) {
      skipped += 1;
      continue;
    }
    const metaPath = path.join(jobsRoot, jobId, 'meta.json');
    let meta = null;
    try {
      meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
    } catch {
      skipped += 1;
      continue;
    }
    if (!meta || !TERMINAL_STATUSES.has(String(meta.status))) {
      skipped += 1;
      continue;
    }
    eligible += 1;
    if (alreadyRecorded.has(String(jobId))) continue;
    pending.push({
      ended: String(meta.ended_at || meta.created_at || ''),
      row: rowFromMeta(jobId, meta, { model, jobsRoot, pricing }),
    });
  }
  pending.sort((a, b) => a.ended.localeCompare(b.ended) || a.row.job_id.localeCompare(b.row.job_id));

  let added = 0;
  transaction(ledgerPath, (rows) => {
    const seen = new Set(rows.map((row) => String(row.job_id)));
    const fresh = [];
    for (const item of pending) {
      if (seen.has(item.row.job_id)) continue;
      seen.add(item.row.job_id);
      fresh.push(item.row);
    }
    added = fresh.length;
    return [...rows, ...fresh];
  });
  return {
    ok: true,
    ledger_path: ledgerPath,
    jobs_root: jobsRoot,
    scanned,
    eligible,
    skipped,
    added,
    total: readLedger(ledgerPath).length,
  };
}
