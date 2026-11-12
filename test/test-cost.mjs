/**
 * Wakeel — cost-model and ledger-migration tests that spend no tokens.
 *
 *   node test/test-cost.mjs
 *
 * Covers: peak boundaries in UTC (01:00/04:00 and 06:00/10:00, Mon-Fri),
 * weekend off-peak, unknown models staying empty, cache_write billed at the
 * input rate, USD -> configured local currency conversion, the running
 * estimate, the ledger column order, and a full legacy-ledger migration that
 * preserves every row and every review/rework_rounds value.
 *
 * Everything runs on fixtures under %TEMP%; the real ledger and real jobs are
 * never read or written.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'wakeel-cost-'));

process.env.WAKEEL_HOME = TMP_ROOT;
process.env.WAKEEL_JOBS_DIR = path.join(TMP_ROOT, 'server-jobs');
process.env.WAKEEL_LEDGER = path.join(TMP_ROOT, 'ledger.csv');
process.env.WAKEEL_NO_TOAST = '1';
process.env.WAKEEL_MODEL = 'deepseek-flash';
delete process.env.DSH_WORKER_JOB_ID;
delete process.env.DSH_WORKER_DEPTH;

const {
  PRICING_PATH,
  computeCost,
  estimateRunningCostLocal,
  format4,
  isPeak,
  ledgerCostFields,
  loadPricing,
  round4,
} = await import('../src/pricing.mjs');
const {
  LEDGER_COLUMNS,
  LEGACY_LEDGER_COLUMNS,
  migrateLedgerCosts,
  readLedger,
  rowFromMeta,
} = await import('../src/ledger.mjs');

/** Usage of the reference job job-20261111-130012-3ed6. */
const job3ed6Tokens = {
  inputTokens: 89_837,
  outputTokens: 75_282,
  cacheReadTokens: 6_639_616,
  cacheWriteTokens: 0,
};

const results = [];
const lines = [];

function log(...args) {
  const line = `[${new Date().toISOString()}] ${args.join(' ')}`;
  lines.push(line);
  process.stdout.write(line + '\n');
}

function check(name, passed, detail) {
  results.push({ name, passed: Boolean(passed), detail: detail ?? null });
  log(`${passed ? 'PASS' : 'FAIL'}  ${name}${detail !== undefined && detail !== null ? ` — ${detail}` : ''}`);
}

const same = (actual, expected) => JSON.stringify(actual) === JSON.stringify(expected);

function writeLegacyLedger(file, rows) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const body =
    '\uFEFF' +
    [LEGACY_LEDGER_COLUMNS.join(','), ...rows.map((row) => LEGACY_LEDGER_COLUMNS.map((column) => row[column] ?? '').join(','))].join('\r\n') +
    '\r\n';
  fs.writeFileSync(file, body, 'utf8');
}

function writeMeta(jobsRoot, jobId, meta) {
  const dir = path.join(jobsRoot, jobId);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify(meta, null, 2) + '\n', 'utf8');
}

function ledgerHeader(file) {
  return fs
    .readFileSync(file, 'utf8')
    .replace(/^\uFEFF/, '')
    .split(/\r?\n/)[0];
}

function parseTool(result) {
  try {
    return JSON.parse(result?.content?.[0]?.text ?? '');
  } catch {
    return { raw: result?.content?.[0]?.text };
  }
}

/** End-to-end check of the dsh_status / dsh_result cost fields on a live server. */
async function serverPayloadChecks() {
  const jobsRoot = path.join(TMP_ROOT, 'server-jobs');
  const ledgerPath = path.join(TMP_ROOT, 'server-ledger.csv');
  const cwd = path.join(TMP_ROOT, 'server-cwd');
  fs.mkdirSync(cwd, { recursive: true });

  const doneId = 'job-20261111-130012-3ed6';
  writeMeta(jobsRoot, doneId, {
    status: 'done',
    category: 'code',
    model: 'deepseek-flash',
    created_at: '2026-11-11T10:00:12.594Z',
    started_at: '2026-11-11T10:00:12.685Z',
    ended_at: '2026-11-11T10:10:05.456Z',
    exit_code: 0,
    duration_seconds: 594,
    task_cwd: cwd,
    tokens: job3ed6Tokens,
  });
  fs.writeFileSync(path.join(jobsRoot, doneId, 'result.md'), 'A short fixture text.\n', 'utf8');

  const unknownId = 'job-20261111-131713-9425';
  writeMeta(jobsRoot, unknownId, {
    status: 'done',
    model: 'deepseek-unknown',
    created_at: '2026-11-11T10:17:13.000Z',
    started_at: '2026-11-11T10:17:13.000Z',
    ended_at: '2026-11-11T10:17:20.000Z',
    exit_code: 0,
    duration_seconds: 7,
    task_cwd: cwd,
    tokens: { inputTokens: 1000, outputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0 },
  });
  fs.writeFileSync(path.join(jobsRoot, unknownId, 'result.md'), 'Another text.\n', 'utf8');

  const runningId = 'job-20261111-150000-abcd';
  writeMeta(jobsRoot, runningId, {
    status: 'running',
    model: 'deepseek-flash',
    created_at: '2026-11-11T09:00:00.000Z',
    started_at: '2026-11-11T09:00:00.000Z',
    ended_at: null,
    runner_pid: process.pid,
    task_cwd: cwd,
    tokens: null,
  });
  fs.writeFileSync(
    path.join(jobsRoot, runningId, 'stdout.log'),
    JSON.stringify({
      type: 'status',
      phase: 'step_end',
      turn: 1,
      step: 1,
      usage: { inputTokens: 1_000_000, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 1_000_000 },
    }) + '\n',
    'utf8',
  );

  process.env.WAKEEL_HOME = TMP_ROOT;
  process.env.WAKEEL_JOBS_DIR = jobsRoot;
  process.env.WAKEEL_LEDGER = ledgerPath;
  process.env.WAKEEL_NO_TOAST = '1';
  process.env.WAKEEL_MODEL = 'deepseek-flash';
  delete process.env.DSH_WORKER_JOB_ID;
  delete process.env.DSH_WORKER_DEPTH;

  const { connectInProcess } = await import('./test-harness.mjs');
  const { client } = await connectInProcess({ name: 'wakeel-cost-test' });
  try {
    const doneStatus = parseTool(await client.callTool({ name: 'dsh_status', arguments: { job_id: doneId } }));
    check(
      'server: dsh_status finished job exposes cost.local/cost.usd/cost.peak',
      doneStatus.cost?.local === 0.2946 && doneStatus.cost?.usd === 0.0786 && doneStatus.cost?.peak === 'no' && doneStatus.cost?.currency === 'SAR',
      JSON.stringify(doneStatus.cost),
    );
    const doneResult = parseTool(await client.callTool({ name: 'dsh_result', arguments: { job_id: doneId } }));
    check(
      'server: dsh_result finished job exposes the same cost',
      doneResult.cost?.local === 0.2946 && doneResult.cost?.usd === 0.0786 && doneResult.cost?.peak === 'no',
      JSON.stringify(doneResult.cost),
    );
    const runningStatus = parseTool(await client.callTool({ name: 'dsh_status', arguments: { job_id: runningId } }));
    check(
      'server: dsh_status running job exposes cost_so_far in the local currency',
      runningStatus.status === 'running' && runningStatus.cost_so_far === 1.125,
      JSON.stringify(runningStatus.cost_so_far),
    );
    const runningResult = parseTool(await client.callTool({ name: 'dsh_result', arguments: { job_id: runningId } }));
    check(
      'server: dsh_result running job exposes cost_so_far in the local currency',
      runningResult.status === 'running' && runningResult.cost_so_far === 1.125,
      JSON.stringify(runningResult.cost_so_far),
    );
    const unknownStatus = parseTool(await client.callTool({ name: 'dsh_status', arguments: { job_id: unknownId } }));
    check(
      'server: unknown model keeps cost empty in the payload',
      unknownStatus.cost?.local === null && unknownStatus.cost?.usd === null && unknownStatus.cost?.peak === 'no',
      JSON.stringify(unknownStatus.cost),
    );
  } finally {
    await client.close();
  }
}

async function main() {
  // ------------------------------------------------------------ pricing file
  const config = loadPricing(PRICING_PATH);
  check('pricing: pricing.json loads', Boolean(config), PRICING_PATH);
  check(
    'pricing: local currency is SAR at 3.75 and enabled',
    config?.local_currency?.code === 'SAR' &&
      config?.local_currency?.usd_rate === 3.75 &&
      config?.local_currency?.enabled === true,
    JSON.stringify(config?.local_currency),
  );
  check(
    'pricing: both required models exist',
    Boolean(config?.models?.['deepseek-flash']) && Boolean(config?.models?.['deepseek-v4-pro']),
    Object.keys(config?.models || {}).join(','),
  );
  check(
    'pricing: flash off-peak rates are 0.003 / 0.15 / 0.60',
    config?.models?.['deepseek-flash']?.off_peak?.cache_hit === 0.003 &&
      config?.models?.['deepseek-flash']?.off_peak?.input === 0.15 &&
      config?.models?.['deepseek-flash']?.off_peak?.output === 0.6,
    JSON.stringify(config?.models?.['deepseek-flash']?.off_peak),
  );
  check(
    'pricing: v4-pro peak rates are 0.044 / 1.32 / 3.96',
    config?.models?.['deepseek-v4-pro']?.peak?.cache_hit === 0.044 &&
      config?.models?.['deepseek-v4-pro']?.peak?.input === 1.32 &&
      config?.models?.['deepseek-v4-pro']?.peak?.output === 3.96,
    JSON.stringify(config?.models?.['deepseek-v4-pro']?.peak),
  );

  // --------------------------------------------------------- peak boundaries
  // 2026-11-09 is a Monday, 2026-11-11 a Wednesday, 2026-11-13 a Friday,
  // 2026-11-14 Saturday and 2026-11-15 Sunday.
  const peakCases = [
    ['Monday 00:59:59.999', '2026-11-09T00:59:59.999Z', false],
    ['Monday 01:00:00.000', '2026-11-09T01:00:00.000Z', true],
    ['Monday 03:59:59.999', '2026-11-09T03:59:59.999Z', true],
    ['Monday 04:00:00.000', '2026-11-09T04:00:00.000Z', false],
    ['Monday 05:59:59.999', '2026-11-09T05:59:59.999Z', false],
    ['Monday 06:00:00.000', '2026-11-09T06:00:00.000Z', true],
    ['Monday 09:59:59.999', '2026-11-09T09:59:59.999Z', true],
    ['Monday 10:00:00.000', '2026-11-09T10:00:00.000Z', false],
    ['Wednesday 10:00:12.685 (job 3ed6)', '2026-11-11T10:00:12.685Z', false],
    ['Friday 09:00 peak', '2026-11-13T09:00:00.000Z', true],
    ['Friday 04:00 off', '2026-11-13T04:00:00.000Z', false],
    ['Saturday 02:00 off', '2026-11-14T02:00:00.000Z', false],
    ['Sunday 07:00 off', '2026-11-15T07:00:00.000Z', false],
    ['Monday 23:00 off', '2026-11-09T23:00:00.000Z', false],
  ];
  for (const [label, instant, expected] of peakCases) {
    check(`peak: ${label} → ${expected ? 'yes' : 'no'}`, isPeak(instant, config) === expected, isPeak(instant, config));
  }
  check('peak: empty timestamp is unknown', isPeak('', config) === null, isPeak('', config));
  check('peak: invalid timestamp is unknown', isPeak('not-a-date', config) === null, isPeak('not-a-date', config));

  // ------------------------------------------------------------- cost maths
  const offPeak = '2026-11-09T05:00:00.000Z';
  const peak = '2026-11-09T02:00:00.000Z';
  const costOf = (model, tokens, startedAt = offPeak) => computeCost({ model, tokens, startedAt, config });

  const inputOff = costOf('deepseek-flash', { inputTokens: 1_000_000 });
  check('cost: flash off-peak 1M input = 0.15 USD', inputOff.usd === 0.15, inputOff.usd);
  check('cost: flash off-peak 1M input = 0.5625 SAR', inputOff.local === 0.5625, inputOff.local);
  const outputPeak = costOf('deepseek-flash', { outputTokens: 1_000_000 }, peak);
  check('cost: flash peak 1M output = 1.2 USD', outputPeak.usd === 1.2, outputPeak.usd);
  check('cost: flash peak 1M output = 4.5 SAR', outputPeak.local === 4.5, outputPeak.local);
  const hitOff = costOf('deepseek-flash', { cacheReadTokens: 1_000_000 });
  check('cost: flash off-peak 1M cache hit = 0.003 USD', hitOff.usd === 0.003, hitOff.usd);
  check('cost: SAR rounding is four decimals', hitOff.local === 0.0113, hitOff.local);
  const writeOff = costOf('deepseek-flash', { cacheWriteTokens: 1_000_000 });
  check('cost: cache_write is billed at the input rate', writeOff.usd === 0.15 && writeOff.local === 0.5625, JSON.stringify(writeOff));
  const proOff = costOf('deepseek-v4-pro', { inputTokens: 1_000_000 });
  check('cost: v4-pro off-peak 1M input = 0.66 USD / 2.475 SAR', proOff.usd === 0.66 && proOff.local === 2.475, JSON.stringify(proOff));
  const proPeak = costOf('deepseek-v4-pro', { outputTokens: 1_000_000 }, peak);
  check('cost: v4-pro peak 1M output = 3.96 USD / 14.85 SAR', proPeak.usd === 3.96 && proPeak.local === 14.85, JSON.stringify(proPeak));

  const job3ed6 = costOf('deepseek-flash', job3ed6Tokens, '2026-11-11T10:00:12.685Z');
  check('cost: job 3ed6 is off-peak at 10:00:12 UTC', job3ed6.peak === false, job3ed6.peak);
  check('cost: job 3ed6 = 0.0786 USD', job3ed6.usd === 0.0786, job3ed6.usd);
  check('cost: job 3ed6 = 0.2946 SAR', job3ed6.local === 0.2946, job3ed6.local);
  const job3ed6Peak = costOf('deepseek-flash', job3ed6Tokens, '2026-11-11T09:00:00.000Z');
  check('cost: the same usage at peak = 0.1571 USD / 0.5892 SAR', job3ed6Peak.usd === 0.1571 && job3ed6Peak.local === 0.5892, JSON.stringify(job3ed6Peak));

  const unknown = costOf('deepseek-unknown', { inputTokens: 1_000_000 });
  check('cost: unknown model leaves cost empty, never guessed', unknown.usd === null && unknown.local === null, JSON.stringify(unknown));
  check('cost: unknown model still reports the peak flag', unknown.peak === false, unknown.peak);
  const noTime = computeCost({ model: 'deepseek-flash', tokens: { inputTokens: 1 }, startedAt: '', config });
  check('cost: missing start instant leaves cost empty', noTime.usd === null && noTime.local === null && noTime.peak === null, JSON.stringify(noTime));
  const noFx = computeCost({
    model: 'deepseek-flash',
    tokens: { inputTokens: 1_000_000 },
    startedAt: offPeak,
    config: { ...config, local_currency: { ...config.local_currency, usd_rate: 0 } },
  });
  check('cost: broken FX leaves the local cost empty', noFx.usd === 0.15 && noFx.local === null, JSON.stringify(noFx));
  const usdOnly = computeCost({
    model: 'deepseek-flash',
    tokens: { inputTokens: 1_000_000 },
    startedAt: offPeak,
    config: { ...config, local_currency: { ...config.local_currency, enabled: false } },
  });
  check('cost: disabling the local currency still reports USD', usdOnly.usd === 0.15 && usdOnly.local === null, JSON.stringify(usdOnly));

  const cells = ledgerCostFields({ model: 'deepseek-flash', tokens: job3ed6Tokens, startedAt: '2026-11-11T10:00:12.685Z', config });
  check('csv cells: peak is yes/no', cells.peak === 'no', cells.peak);
  check('csv cells: cost_local has four decimals', cells.cost_local === '0.2946', cells.cost_local);
  check('csv cells: cost_usd has four decimals', cells.cost_usd === '0.0786', cells.cost_usd);
  const unknownCells = ledgerCostFields({ model: 'deepseek-unknown', tokens: job3ed6Tokens, startedAt: offPeak, config });
  check('csv cells: unknown model gives empty cost cells', unknownCells.peak === 'no' && unknownCells.cost_local === '' && unknownCells.cost_usd === '', JSON.stringify(unknownCells));
  check('csv cells: 0.01125 SAR formats as 0.0113', format4(round4(0.01125)) === '0.0113', format4(round4(0.01125)));

  // --------------------------------------------------------- running estimate
  const estimate = estimateRunningCostLocal({
    model: 'deepseek-flash',
    usage: { inputTokens: 1_000_000, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
    tokensSoFar: 1_000_000,
    startedAt: offPeak,
    config,
  });
  check('running: estimate from usage split = 0.5625 SAR', estimate === 0.5625, estimate);
  const estimateFallback = estimateRunningCostLocal({
    model: 'deepseek-flash',
    usage: null,
    tokensSoFar: 1_000_000,
    startedAt: offPeak,
    config,
  });
  check('running: fallback counts tokens_so_far as input = 0.5625 SAR', estimateFallback === 0.5625, estimateFallback);
  const estimatePeak = estimateRunningCostLocal({
    model: 'deepseek-flash',
    usage: { inputTokens: 1_000_000 },
    tokensSoFar: 1_000_000,
    startedAt: peak,
    config,
  });
  check('running: estimate uses the job start regime = 1.125 SAR', estimatePeak === 1.125, estimatePeak);
  check(
    'running: unknown model estimate is null',
    estimateRunningCostLocal({ model: 'deepseek-unknown', usage: { inputTokens: 1 }, tokensSoFar: 1, startedAt: offPeak, config }) === null,
    null,
  );

  // --------------------------------------------------------------- header
  const expectedColumns = [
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
  check('ledger columns: exact order with peak/cost_local/cost_usd after cache_write and resumed_from last', same(LEDGER_COLUMNS, expectedColumns), LEDGER_COLUMNS.join(','));

  // --------------------------------------------------------- rowFromMeta
  const row = rowFromMeta(
    'job-20261111-130012-3ed6',
    {
      status: 'done',
      model: 'deepseek-flash',
      category: 'code',
      created_at: '2026-11-11T10:00:12.594Z',
      started_at: '2026-11-11T10:00:12.685Z',
      ended_at: '2026-11-11T10:10:05.456Z',
      duration_seconds: 594,
      tokens: job3ed6Tokens,
      review: 'accepted',
      rework_rounds: 0,
    },
    { toolCalls: 70, pricing: config },
  );
  check('rowFromMeta: peak and costs are added', row.peak === 'no' && row.cost_local === '0.2946' && row.cost_usd === '0.0786', JSON.stringify({ peak: row.peak, local: row.cost_local, usd: row.cost_usd }));
  check('rowFromMeta: existing fields untouched', row.tool_calls === 70 && row.review === 'accepted' && row.rework_rounds === 0, `${row.tool_calls}/${row.review}/${row.rework_rounds}`);

  // ------------------------------------------------------------- migration
  const metricsDir = path.join(TMP_ROOT, 'metrics');
  const jobsRoot = path.join(TMP_ROOT, 'jobs');
  const ledgerPath = path.join(metricsDir, 'ledger.csv');
  const backupPath = path.join(metricsDir, 'backup', 'ledger-before-cost.csv');

  writeMeta(jobsRoot, 'job-20261111-130012-3ed6', {
    status: 'done',
    model: 'deepseek-flash',
    created_at: '2026-11-11T10:00:12.594Z',
    started_at: '2026-11-11T10:00:12.685Z',
    tokens: job3ed6Tokens,
    review: 'rejected',
    rework_rounds: 9,
  });
  writeMeta(jobsRoot, 'job-20261111-131713-9425', {
    status: 'done',
    model: 'deepseek-unknown',
    created_at: '2026-11-11T10:17:13.000Z',
    started_at: '2026-11-11T10:17:13.000Z',
    tokens: { inputTokens: 1307, outputTokens: 117, cacheReadTokens: 6144, cacheWriteTokens: 0 },
  });
  writeMeta(jobsRoot, 'job-20261111-125801-5dfd', {
    status: 'done',
    model: 'deepseek-v4-pro',
    created_at: '2026-11-11T09:58:01.000Z',
    started_at: '2026-11-11T09:58:01.000Z',
    tokens: { inputTokens: 1_000_000, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 1_000_000 },
  });

  const legacyRows = [
    {
      job_id: 'job-20261111-130012-3ed6',
      date: '2026-11-11',
      category: 'other',
      status: 'done',
      minutes: '9.9',
      input_tokens: '89837',
      output_tokens: '75282',
      cache_read_tokens: '6639616',
      cache_write_tokens: '0',
      tool_calls: '70',
      model: 'deepseek-flash',
      review: 'accepted',
      rework_rounds: '0',
    },
    {
      job_id: 'job-20261111-131713-9425',
      date: '2026-11-11',
      category: 'other',
      status: 'done',
      minutes: '0.4',
      input_tokens: '1307',
      output_tokens: '117',
      cache_read_tokens: '6144',
      cache_write_tokens: '0',
      tool_calls: '0',
      model: 'deepseek-unknown',
      review: 'rework',
      rework_rounds: '2',
    },
    {
      job_id: 'job-missing-meta-0001',
      date: '2026-11-11',
      category: 'files',
      status: 'done',
      minutes: '1.0',
      input_tokens: '10',
      output_tokens: '5',
      cache_read_tokens: '0',
      cache_write_tokens: '0',
      tool_calls: '1',
      model: 'deepseek-flash',
      review: 'rejected',
      rework_rounds: '3',
    },
    {
      job_id: 'job-20261111-125801-5dfd',
      date: '2026-11-11',
      category: 'other',
      status: 'done',
      minutes: '1.2',
      input_tokens: '1000000',
      output_tokens: '0',
      cache_read_tokens: '0',
      cache_write_tokens: '1000000',
      tool_calls: '4',
      model: 'deepseek-v4-pro',
      review: '',
      rework_rounds: '0',
    },
  ];
  // The meta.json of 3ed6 intentionally disagrees with the ledger review, to
  // prove the migration preserves the ledger verdict, never re-derives it.
  writeLegacyLedger(ledgerPath, legacyRows);
  const originalBytes = fs.readFileSync(ledgerPath);

  const migrated = migrateLedgerCosts({ ledgerPath, backupPath, jobsRoot });
  check('migration: reports migrated with four rows', migrated.migrated === true && migrated.rows === 4, JSON.stringify(migrated));
  check('migration: backup was created', migrated.backup_created === true && fs.existsSync(backupPath), backupPath);
  check('migration: backup bytes equal the original', Buffer.compare(fs.readFileSync(backupPath), originalBytes) === 0, null);
  check('migration: header is the new layout', ledgerHeader(ledgerPath) === LEDGER_COLUMNS.join(','), ledgerHeader(ledgerPath));
  check('migration: BOM is preserved', fs.readFileSync(ledgerPath)[0] === 0xef && fs.readFileSync(ledgerPath)[1] === 0xbb && fs.readFileSync(ledgerPath)[2] === 0xbf, null);

  const after = readLedger(ledgerPath);
  check('migration: no row lost', after.length === 4, after.length);
  check('migration: row order preserved', after.map((item) => item.job_id).join(',') === legacyRows.map((item) => item.job_id).join(','), after.map((item) => item.job_id).join(','));
  check(
    'migration: all legacy cells preserved',
    after.every((item, index) =>
      LEGACY_LEDGER_COLUMNS.every((column) => String(item[column]) === String(legacyRows[index][column])),
    ),
    null,
  );
  check(
    'migration: review/rework_rounds survive (ledger wins over meta)',
    after[0].review === 'accepted' && after[0].rework_rounds === '0' && after[1].review === 'rework' && after[1].rework_rounds === '2' && after[2].review === 'rejected' && after[2].rework_rounds === '3',
    after.map((item) => `${item.job_id}:${item.review}/${item.rework_rounds}`).join(', '),
  );
  check('migration: off-peak row is priced and converted', after[0].peak === 'no' && after[0].cost_usd === '0.0786' && after[0].cost_local === '0.2946', `${after[0].peak}/${after[0].cost_usd}/${after[0].cost_local}`);
  check('migration: unknown model stays empty', after[1].peak === 'no' && after[1].cost_local === '' && after[1].cost_usd === '', `${after[1].peak}/${after[1].cost_local}/${after[1].cost_usd}`);
  check('migration: missing meta leaves peak and cost empty', after[2].peak === '' && after[2].cost_local === '' && after[2].cost_usd === '', `${after[2].peak}/${after[2].cost_local}/${after[2].cost_usd}`);
  check('migration: peak row prices cache_write as input', after[3].peak === 'yes' && after[3].cost_usd === '2.6400' && after[3].cost_local === '9.9000', `${after[3].peak}/${after[3].cost_usd}/${after[3].cost_local}`);
  check('migration: SAR total sums the priced rows', migrated.cost_local === 10.1946, migrated.cost_local);
  check('migration: USD total sums the priced rows', migrated.cost_usd === 2.7186, migrated.cost_usd);
  check('migration: totals count peak/off-peak/empty rows', migrated.peak_rows === 1 && migrated.off_peak_rows === 1 && migrated.empty_cost_rows === 2, `${migrated.peak_rows}/${migrated.off_peak_rows}/${migrated.empty_cost_rows}`);

  const beforeSecondRun = fs.readFileSync(ledgerPath);
  const secondRun = migrateLedgerCosts({ ledgerPath, backupPath, jobsRoot });
  check('migration: second run is a no-op', secondRun.migrated === false && secondRun.already_migrated === true && secondRun.rows === 4, JSON.stringify(secondRun));
  check('migration: second run does not touch the file', Buffer.compare(fs.readFileSync(ledgerPath), beforeSecondRun) === 0, null);
  check('migration: second run does not overwrite the backup', Buffer.compare(fs.readFileSync(backupPath), originalBytes) === 0, null);

  await serverPayloadChecks();

  // --------------------------------------------------------------- summary
  log(`SUMMARY passed=${results.filter((item) => item.passed).length}/${results.length} tmp=${TMP_ROOT}`);
}

main()
  .catch((error) => {
    log(`FATAL ${error && error.stack ? error.stack : String(error)}`);
    process.exitCode = 1;
  })
  .finally(() => {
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
