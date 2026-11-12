/**
 * Wakeel — metrics ledger tests that cost no model tokens.
 *
 *   node test/test-metrics.mjs
 *
 * Every job runs test-stub-dsh.mjs (via WAKEEL_DSH_ENTRY) inside a temporary
 * jobs root and writes to a temporary ledger, so production jobs and the real
 * ledger are untouched. Covers: one row for each of the four terminal states,
 * no duplicates, dsh_review, backfill rules, BOM/header, privacy, and the rule
 * that a ledger write failure never changes a job's status.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const STUB = path.join(HERE, 'test-stub-dsh.mjs');
const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'wakeel-metrics-'));
const JOBS = path.join(TMP_ROOT, 'jobs');
const LEDGER = path.join(TMP_ROOT, 'ledger.csv');
const CWD = path.join(TMP_ROOT, 'cwd');
const BF_JOBS = path.join(TMP_ROOT, 'backfill-jobs');
const BF_LEDGER = path.join(TMP_ROOT, 'backfill-ledger.csv');
const BAD_JOBS = path.join(TMP_ROOT, 'bad-jobs');
const BAD_LEDGER = path.join(TMP_ROOT, 'bad-ledger', 'ledger.csv');
fs.mkdirSync(CWD, { recursive: true });
fs.mkdirSync(JOBS, { recursive: true });
fs.mkdirSync(BF_JOBS, { recursive: true });
fs.mkdirSync(BAD_JOBS, { recursive: true });
fs.mkdirSync(path.dirname(BAD_LEDGER), { recursive: true });
// A directory at the ledger path makes the atomic rename fail (EISDIR/EPERM).
fs.mkdirSync(BAD_LEDGER, { recursive: true });

// Configure every path before loading any module that reads the environment.
process.env.WAKEEL_HOME = TMP_ROOT;
process.env.WAKEEL_JOBS_DIR = JOBS;
process.env.WAKEEL_LEDGER = LEDGER;
process.env.WAKEEL_NO_TOAST = '1';
process.env.WAKEEL_MODEL = 'stub-model';
delete process.env.DSH_WORKER_JOB_ID;
delete process.env.DSH_WORKER_DEPTH;

const { LEDGER_COLUMNS, CATEGORIES, readLedger, syncLedgerFromJobs } = await import('../src/ledger.mjs');

const lines = [];
const results = [];
const clients = [];
const startedJobs = [];
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function log(...args) {
  const line = `[${new Date().toISOString()}] ${args.join(' ')}`;
  lines.push(line);
  process.stdout.write(line + '\n');
}

function check(name, passed, detail) {
  results.push({ name, passed: Boolean(passed), detail: detail ?? null });
  log(`${passed ? 'PASS' : 'FAIL'}  ${name}${detail !== undefined && detail !== null ? ` — ${detail}` : ''}`);
}

function parse(result) {
  try {
    return JSON.parse(result?.content?.[0]?.text ?? '');
  } catch {
    return { raw: result?.content?.[0]?.text };
  }
}

function baseEnv(extra = {}) {
  const env = { ...process.env };
  delete env.DSH_WORKER_JOB_ID;
  delete env.DSH_WORKER_DEPTH;
  return {
    ...env,
    WAKEEL_HOME: TMP_ROOT,
    WAKEEL_DSH_ENTRY: STUB,
    WAKEEL_NO_TOAST: '1',
    WAKEEL_MODEL: 'stub-model',
    ...extra,
  };
}

async function connect(extraEnv = {}) {
  delete process.env.DSH_WORKER_JOB_ID;
  delete process.env.DSH_WORKER_DEPTH;
  Object.assign(process.env, baseEnv(extraEnv));
  const { connectInProcess } = await import('./test-harness.mjs');
  const { client } = await connectInProcess({ name: 'wakeel-metrics-test' });
  clients.push({ client });
  return client;
}

async function call(client, name, args = {}) {
  const result = await client.callTool({ name, arguments: args });
  return { payload: parse(result), isError: result.isError === true };
}

async function waitFor(client, jobId, predicate, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    const { payload } = await call(client, 'dsh_status', { job_id: jobId });
    last = payload;
    if (predicate(payload)) return payload;
    await sleep(200);
  }
  return last;
}

function rowOf(jobId, ledgerPath = LEDGER) {
  return readLedger(ledgerPath).find((row) => row.job_id === jobId) || null;
}

function countRows(jobId, ledgerPath = LEDGER) {
  return readLedger(ledgerPath).filter((row) => row.job_id === jobId).length;
}

function ledgerHeader(file) {
  const raw = fs.readFileSync(file);
  return {
    bom: raw.length >= 3 && raw[0] === 0xef && raw[1] === 0xbb && raw[2] === 0xbf,
    header: raw.toString('utf8').replace(/^\uFEFF/, '').split(/\r?\n/)[0],
  };
}

function writeBackfillMeta(jobId, meta) {
  const dir = path.join(BF_JOBS, jobId);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'meta.json'),
    JSON.stringify({ job_id: jobId, title: 'BACKFILL-SECRET-TITLE', task_cwd: 'C:\\BACKFILL-SECRET-PATH', ...meta }, null, 2) + '\n',
    'utf8',
  );
}

function killLeftovers() {
  for (const jobId of startedJobs) {
    let meta = null;
    try {
      meta = JSON.parse(fs.readFileSync(path.join(JOBS, jobId, 'meta.json'), 'utf8'));
    } catch {
      continue;
    }
    for (const pid of [meta.runner_pid, meta.dsh_pid]) {
      if (!Number.isInteger(Number(pid)) || Number(pid) <= 0) continue;
      try {
        process.kill(Number(pid));
      } catch {
        /* already gone */
      }
    }
  }
}

async function main() {
  const client = await connect({ WAKEEL_JOBS_DIR: JOBS, WAKEEL_LEDGER: LEDGER });

  // ------------------------------------------------------------ tool schema
  const tools = await client.listTools();
  const reviewTool = tools.tools.find((tool) => tool.name === 'dsh_review');
  const startTool = tools.tools.find((tool) => tool.name === 'dsh_start');
  check('schema: dsh_review exists', Boolean(reviewTool), reviewTool?.name);
  check(
    'schema: dsh_review verdict enum is the three English values',
    JSON.stringify(reviewTool?.inputSchema?.properties?.verdict?.enum) ===
      JSON.stringify(['accepted', 'rework', 'rejected']),
    JSON.stringify(reviewTool?.inputSchema?.properties?.verdict?.enum),
  );
  check(
    'schema: dsh_start category enum matches the six values',
    JSON.stringify(startTool?.inputSchema?.properties?.category?.enum) === JSON.stringify(CATEGORIES),
    JSON.stringify(startTool?.inputSchema?.properties?.category?.enum),
  );

  // ------------------------------------------------------- done + privacy
  const secretTask =
    'TOP-SECRET-TASK-TEXT write a secret report at C:\\temp\\secret-folder\\top-secret.txt ' +
    'STUB_TOOL_MS=100 STUB_HOLD_MS=250 STUB_FINAL=TOP-SECRET-RESULT-TEXT';
  const doneStart = await call(client, 'dsh_start', {
    task: secretTask,
    cwd: CWD,
    title: 'TOP-SECRET-TITLE-NAME',
    category: 'code',
    timeout_min: 1,
  });
  const doneId = doneStart.payload.job_id;
  if (doneId) startedJobs.push(doneId);
  const doneFinal = await waitFor(client, doneId, (status) => status.status !== 'running');
  check('done: job reaches done', doneFinal?.status === 'done' && doneFinal?.exit_code === 0, doneFinal?.status);

  const doneRow = rowOf(doneId);
  check('done: exactly one ledger row', countRows(doneId) === 1, countRows(doneId));
  check('done: status is done', doneRow?.status === 'done', doneRow?.status);
  check('done: category is stored', doneRow?.category === 'code', doneRow?.category);
  check('done: model is stored', doneRow?.model === 'stub-model', doneRow?.model);
  check('done: Gregorian date shape', /^\d{4}-\d{2}-\d{2}$/.test(String(doneRow?.date)), doneRow?.date);
  check(
    'done: token counters are correct',
    doneRow?.input_tokens === '30' &&
      doneRow?.output_tokens === '10' &&
      doneRow?.cache_read_tokens === '0' &&
      doneRow?.cache_write_tokens === '0',
    `${doneRow?.input_tokens}/${doneRow?.output_tokens}/${doneRow?.cache_read_tokens}/${doneRow?.cache_write_tokens}`,
  );
  check('done: tool_calls counts both stub calls', doneRow?.tool_calls === '2', doneRow?.tool_calls);
  check('done: review starts empty', doneRow?.review === '', JSON.stringify(doneRow?.review));
  check('done: rework_rounds starts at zero', doneRow?.rework_rounds === '0', doneRow?.rework_rounds);
  check('done: minutes is numeric', Number.isFinite(Number(doneRow?.minutes)), doneRow?.minutes);

  const header = ledgerHeader(LEDGER);
  check('csv: starts with a UTF-8 BOM', header.bom === true, header.bom);
  check('csv: header matches the required column order', header.header === LEDGER_COLUMNS.join(','), header.header);

  const ledgerText = fs.readFileSync(LEDGER, 'utf8');
  const forbidden = [
    'TOP-SECRET-TASK-TEXT',
    'TOP-SECRET-TITLE-NAME',
    'TOP-SECRET-RESULT-TEXT',
    'C:\\temp',
    'secret-folder',
    'top-secret.txt',
  ];
  check(
    'privacy: ledger contains no task, title, path or result text',
    forbidden.every((needle) => !ledgerText.includes(needle)),
    forbidden.filter((needle) => ledgerText.includes(needle)).join(' | '),
  );
  const meta = JSON.parse(fs.readFileSync(path.join(JOBS, doneId, 'meta.json'), 'utf8'));
  check('meta: category persisted', meta.category === 'code' && meta.model === 'stub-model', `${meta.category}/${meta.model}`);

  // ---------------------------------------------------------------- failed
  const failedStart = await call(client, 'dsh_start', {
    task: 'FAILED-CASE STUB_TOOL_MS=80 STUB_HOLD_MS=100 STUB_EXIT=7 STUB_FINAL=FAIL-SECRET',
    cwd: CWD,
    category: 'setup',
    timeout_min: 1,
  });
  const failedId = failedStart.payload.job_id;
  if (failedId) startedJobs.push(failedId);
  const failedFinal = await waitFor(client, failedId, (status) => status.status !== 'running');
  check('failed: job reaches failed', failedFinal?.status === 'failed', failedFinal?.status);
  check('failed: one ledger row', countRows(failedId) === 1, countRows(failedId));
  check('failed: row status is failed', rowOf(failedId)?.status === 'failed', rowOf(failedId)?.status);

  // ---------------------------------------------------------------- timeout
  const timeoutStart = await call(client, 'dsh_start', {
    task: 'TIMEOUT-CASE STUB_TOOL_MS=80 STUB_HOLD_MS=6000',
    cwd: CWD,
    category: 'research',
    timeout_min: 0.02,
  });
  const timeoutId = timeoutStart.payload.job_id;
  if (timeoutId) startedJobs.push(timeoutId);
  const timeoutFinal = await waitFor(client, timeoutId, (status) => status.status !== 'running', 20_000);
  check('timeout: job reaches timeout', timeoutFinal?.status === 'timeout', timeoutFinal?.status);
  check('timeout: one ledger row', countRows(timeoutId) === 1, countRows(timeoutId));
  check('timeout: row status is timeout', rowOf(timeoutId)?.status === 'timeout', rowOf(timeoutId)?.status);

  // -------------------------------------------------------------- cancelled
  const cancelStart = await call(client, 'dsh_start', {
    task: 'CANCEL-CASE STUB_TOOL_MS=80 STUB_HOLD_MS=8000',
    cwd: CWD,
    category: 'design',
    timeout_min: 1,
  });
  const cancelId = cancelStart.payload.job_id;
  if (cancelId) startedJobs.push(cancelId);
  await waitFor(client, cancelId, (status) => status.status === 'running', 5_000);
  const cancelled = await call(client, 'dsh_cancel', { job_id: cancelId });
  check('cancelled: dsh_cancel reports cancelled', cancelled.payload.status === 'cancelled', cancelled.payload.status);
  await waitFor(client, cancelId, (status) => status.status === 'cancelled', 5_000);
  check('cancelled: one ledger row', countRows(cancelId) === 1, countRows(cancelId));
  check('cancelled: row status is cancelled', rowOf(cancelId)?.status === 'cancelled', rowOf(cancelId)?.status);

  // ---------------------------------------------------------------- dedupe
  const totalBefore = readLedger(LEDGER).length;
  await call(client, 'dsh_status', { job_id: doneId });
  await call(client, 'dsh_cancel', { job_id: doneId });
  syncLedgerFromJobs({ jobsRoot: JOBS, ledgerPath: LEDGER, model: 'stub-model' });
  syncLedgerFromJobs({ jobsRoot: JOBS, ledgerPath: LEDGER, model: 'stub-model' });
  const totalAfter = readLedger(LEDGER).length;
  const ids = readLedger(LEDGER).map((row) => row.job_id);
  check('dedupe: repeated status/cancel/backfill adds no rows', totalAfter === totalBefore, `${totalBefore} -> ${totalAfter}`);
  check(
    'dedupe: every job_id appears exactly once',
    ids.length === new Set(ids).size,
    `${ids.length} rows / ${new Set(ids).size} ids`,
  );
  check('dedupe: four terminal jobs each have a row', [doneId, failedId, timeoutId, cancelId].every((id) => countRows(id) === 1), null);

  // ------------------------------------------------------------ dsh_review
  const review = await call(client, 'dsh_review', { job_id: doneId, verdict: 'rework', rework_rounds: 2 });
  check(
    'review: verdict and rework_rounds returned',
    review.isError === false && review.payload.review === 'rework' && review.payload.rework_rounds === 2,
    JSON.stringify(review.payload),
  );
  check('review: ledger row is updated', review.payload.ledger_updated === true, review.payload.ledger_updated);
  const reviewedMeta = JSON.parse(fs.readFileSync(path.join(JOBS, doneId, 'meta.json'), 'utf8'));
  check(
    'review: meta.json updated without changing status',
    reviewedMeta.review === 'rework' && reviewedMeta.rework_rounds === 2 && reviewedMeta.status === 'done',
    `${reviewedMeta.review}/${reviewedMeta.rework_rounds}/${reviewedMeta.status}`,
  );
  const reviewedRow = rowOf(doneId);
  check(
    'review: ledger row updated without changing other fields',
    reviewedRow?.review === 'rework' &&
      reviewedRow?.rework_rounds === '2' &&
      reviewedRow?.status === 'done' &&
      reviewedRow?.input_tokens === '30' &&
      reviewedRow?.tool_calls === '2',
    JSON.stringify(reviewedRow),
  );
  const invalidReview = await call(client, 'dsh_review', { job_id: doneId, verdict: 'maybe' });
  check('review: invalid verdict is refused', invalidReview.isError === true, invalidReview.payload.error);
  const noRounds = await call(client, 'dsh_review', { job_id: doneId, verdict: 'accepted' });
  check(
    'review: omitted rework_rounds keeps the previous value',
    noRounds.isError === false && noRounds.payload.rework_rounds === 2,
    noRounds.payload.rework_rounds,
  );
  const missingReview = await call(client, 'dsh_review', { job_id: 'job-does-not-exist', verdict: 'accepted' });
  check('review: unknown job is refused', missingReview.isError === true, missingReview.payload.error);

  // --------------------------------------------------------------- backfill
  const baseTokens = { inputTokens: 11, outputTokens: 7, cacheReadTokens: 3, cacheWriteTokens: 2, totalTokens: 23 };
  const at = (minute) => `2026-11-10T12:${String(minute).padStart(2, '0')}:00.000Z`;
  writeBackfillMeta('job-20261110-120000-aaaa', {
    status: 'done', created_at: at(0), started_at: at(0), ended_at: at(1), duration_seconds: 60,
    tokens: baseTokens, category: 'research', review: 'accepted', rework_rounds: 1,
  });
  fs.writeFileSync(
    path.join(BF_JOBS, 'job-20261110-120000-aaaa', 'stdout.log'),
    [
      JSON.stringify({ type: 'tool_call', callId: 'c1', tool: 'pwsh' }),
      JSON.stringify({ type: 'tool_result', callId: 'c1' }),
      JSON.stringify({ type: 'tool_call', callId: 'c2', tool: 'read' }),
      JSON.stringify({ type: 'tool_result', callId: 'c2' }),
    ].join('\n') + '\n',
    'utf8',
  );
  writeBackfillMeta('job-20261110-120100-bbbb', {
    status: 'failed', created_at: at(1), started_at: at(1), ended_at: at(2), duration_seconds: 60,
    tokens: null,
  });
  writeBackfillMeta('job-20261110-120200-cccc', {
    status: 'timeout', created_at: at(2), started_at: at(2), ended_at: at(3), duration_seconds: 60,
    tokens: null,
  });
  writeBackfillMeta('job-20261110-120300-dddd', {
    status: 'cancelled', created_at: at(3), started_at: at(3), ended_at: at(4), duration_seconds: 60,
    tokens: null,
  });
  writeBackfillMeta('job-guardtest-ignore', { status: 'done', created_at: at(5), ended_at: at(6) });
  writeBackfillMeta('tmp-scratch-ignore', { status: 'done', created_at: at(5), ended_at: at(6) });
  writeBackfillMeta('job-running-ignore', { status: 'running', created_at: at(5) });
  fs.mkdirSync(path.join(BF_JOBS, 'no-meta-folder'), { recursive: true });

  const firstSync = syncLedgerFromJobs({ jobsRoot: BF_JOBS, ledgerPath: BF_LEDGER, model: 'backfill-model' });
  check('backfill: only finished real jobs are eligible', firstSync.eligible === 4 && firstSync.added === 4, JSON.stringify(firstSync));
  check('backfill: guardtest/temp/running/no-meta excluded', firstSync.skipped === 4, firstSync.skipped);
  const backfillRows = readLedger(BF_LEDGER);
  check('backfill: four rows written', backfillRows.length === 4, backfillRows.length);
  check(
    'backfill: statuses preserved',
    backfillRows.map((row) => row.status).join(',') === 'done,failed,timeout,cancelled',
    backfillRows.map((row) => row.status).join(','),
  );
  check(
    'backfill: date, tokens, category, review and model filled',
    backfillRows[0].date === '2026-11-10' &&
      backfillRows[0].input_tokens === '11' &&
      backfillRows[0].output_tokens === '7' &&
      backfillRows[0].cache_read_tokens === '3' &&
      backfillRows[0].cache_write_tokens === '2' &&
      backfillRows[0].category === 'research' &&
      backfillRows[0].review === 'accepted' &&
      backfillRows[0].rework_rounds === '1' &&
      backfillRows[0].model === 'backfill-model',
    JSON.stringify(backfillRows[0]),
  );
  check('backfill: missing category defaults to other', backfillRows[1].category === 'other', backfillRows[1].category);
  check('backfill: missing tokens become zero', backfillRows[1].input_tokens === '0', backfillRows[1].input_tokens);
  check('backfill: tool_calls counted from the job stdout.log', backfillRows[0].tool_calls === '2', backfillRows[0].tool_calls);
  check('backfill: missing stdout yields zero tool_calls', backfillRows.slice(1).every((row) => row.tool_calls === '0'), null);
  const secondSync = syncLedgerFromJobs({ jobsRoot: BF_JOBS, ledgerPath: BF_LEDGER, model: 'backfill-model' });
  check('backfill: second run is idempotent', secondSync.added === 0 && secondSync.total === 4, JSON.stringify(secondSync));
  const bfHeader = ledgerHeader(BF_LEDGER);
  check('backfill: BOM and header are correct', bfHeader.bom && bfHeader.header === LEDGER_COLUMNS.join(','), bfHeader.header);
  const bfText = fs.readFileSync(BF_LEDGER, 'utf8');
  check(
    'backfill privacy: no title or path from meta',
    !bfText.includes('BACKFILL-SECRET-TITLE') && !bfText.includes('BACKFILL-SECRET-PATH'),
    null,
  );

  // -------------------------------------------- ledger failure is harmless
  process.env.WAKEEL_LEDGER = BAD_LEDGER;
  const badStart = await call(client, 'dsh_start', {
    task: 'LEDGER-FAILURE-CASE STUB_TOOL_MS=80 STUB_HOLD_MS=100 STUB_FINAL=STUB-LEDGER-OK',
    cwd: CWD,
    category: 'files',
    timeout_min: 1,
  });
  const badId = badStart.payload.job_id;
  if (badId) startedJobs.push(badId);
  const badFinal = await waitFor(client, badId, (status) => status.status !== 'running', 20_000);
  check(
    'ledger failure: job still ends done with exit 0',
    badFinal?.status === 'done' && badFinal?.exit_code === 0,
    `${badFinal?.status}/${badFinal?.exit_code}`,
  );
  const badMeta = JSON.parse(fs.readFileSync(path.join(JOBS, badId, 'meta.json'), 'utf8'));
  check('ledger failure: meta.json status is untouched', badMeta.status === 'done' && badMeta.exit_code === 0, badMeta.status);
  const badStderr = fs.readFileSync(path.join(JOBS, badId, 'stderr.log'), 'utf8');
  check('ledger failure: error is reported to the job stderr.log', badStderr.includes('[ledger]'), badStderr.split(/\r?\n/).find((line) => line.includes('[ledger]')) || '');
  const stillAlive = await call(client, 'dsh_status', { job_id: badId });
  check('ledger failure: server still answers dsh_status', stillAlive.payload.status === 'done', stillAlive.payload.status);

  for (const entry of clients) {
    try {
      await entry.client.close();
    } catch {
      /* already closed */
    }
  }
  log(`SUMMARY passed=${results.filter((item) => item.passed).length}/${results.length} tmp=${TMP_ROOT}`);
}

main()
  .catch((error) => {
    log(`FATAL ${error && error.stack ? error.stack : String(error)}`);
    process.exitCode = 1;
  })
  .finally(async () => {
    for (const entry of clients) {
      try {
        await entry.client.close();
      } catch {
        /* already closed */
      }
    }
    killLeftovers();
    await sleep(300);
    try {
      fs.rmSync(TMP_ROOT, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    } catch (error) {
      log(`cleanup warning: ${error.message}`);
    }
    const failed = results.filter((item) => !item.passed);
    const summary = {
      finished_at: new Date().toISOString(),
      total: results.length,
      passed: results.length - failed.length,
      failed: failed.map((item) => item.name),
      results,
    };
    process.stdout.write(`\n${JSON.stringify(summary, null, 2)}\n`);
    if (failed.length > 0) process.exitCode = 1;
  });
