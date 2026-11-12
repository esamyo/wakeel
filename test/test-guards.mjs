/**
 * Wakeel — guard-rail tests that cost no model tokens.
 *
 *   node test/test-guards.mjs
 *
 * Covers: the 3-job concurrency cap, the stale-job reconciler, result
 * condensation (existing handoff / truncation fallback), cancel of an already
 * finished job, and job-id path-traversal rejection.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'wakeel-guards-'));

// Point every path at the throw-away folder before the modules load, so a test
// can never touch a real Wakeel home.
process.env.WAKEEL_HOME = TMP_ROOT;
process.env.WAKEEL_JOBS_DIR = path.join(TMP_ROOT, 'jobs');
process.env.WAKEEL_LEDGER = path.join(TMP_ROOT, 'ledger.csv');
process.env.WAKEEL_NO_TOAST = '1';

const { JOBS_ROOT, jobPaths, writeJsonAtomic, nowIso } = await import('../src/job-lib.mjs');
const { connectInProcess } = await import('./test-harness.mjs');
fs.mkdirSync(JOBS_ROOT, { recursive: true });

const created = [];

function parse(result) {
  try {
    return JSON.parse(result?.content?.[0]?.text ?? '');
  } catch {
    return { raw: result?.content?.[0]?.text };
  }
}

/** Create a fake "running" job whose owner PID is this live process. */
function fakeRunningJob(suffix) {
  const jobId = `job-guardtest-${suffix}`;
  const paths = jobPaths(jobId);
  fs.mkdirSync(paths.dir, { recursive: true });
  writeJsonAtomic(paths.meta, {
    job_id: jobId,
    title: `guard test ${suffix}`,
    status: 'running',
    created_at: nowIso(),
    started_at: nowIso(),
    ended_at: null,
    exit_code: null,
    timeout_min: 60,
    // Distinct per fake job: the cwd lock is tested separately and must not
    // mask the concurrency-cap assertion.
    task_cwd: path.join(TMP_ROOT, `guard-cwd-${suffix}`),
    runner_pid: process.pid,
    dsh_pid: null,
  });
  created.push(paths.dir);
  return jobId;
}

/** Create a fake "running" job whose owner PID is provably dead. */
function fakeStaleJob(suffix) {
  const jobId = `job-guardtest-${suffix}`;
  const paths = jobPaths(jobId);
  fs.mkdirSync(paths.dir, { recursive: true });
  writeJsonAtomic(paths.meta, {
    job_id: jobId,
    title: `stale test ${suffix}`,
    status: 'running',
    created_at: new Date(Date.now() - 3_600_000).toISOString(),
    started_at: new Date(Date.now() - 3_600_000).toISOString(),
    ended_at: null,
    exit_code: null,
    timeout_min: 60,
    task_cwd: TMP_ROOT,
    runner_pid: 999_999,
    dsh_pid: null,
  });
  fs.writeFileSync(paths.stdout, '', 'utf8');
  created.push(paths.dir);
  return jobId;
}

const results = [];
function check(name, passed, detail) {
  results.push({ name, passed, detail });
  console.log(`${passed ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
}

async function main() {
  const { client } = await connectInProcess({ name: 'wakeel-guard-tests' });

  // 1) concurrency cap -----------------------------------------------------
  const fakes = ['a', 'b', 'c'].map(fakeRunningJob);
  const refused = parse(
    await client.callTool({ name: 'dsh_start', arguments: { task: 'should be refused', timeout_min: 1 } }),
  );
  check(
    'fourth concurrent job is refused',
    refused.error?.includes('3') === true && /limit|maximum/i.test(refused.error),
    refused.error,
  );
  check('refusal lists the three busy jobs', fakes.every((id) => refused.error.includes(id)), null);

  // 2) stale reconciler ----------------------------------------------------
  const stale = fakeStaleJob('stale');
  const staleStatus = parse(await client.callTool({ name: 'dsh_status', arguments: { job_id: stale } }));
  check(
    'dead-owner job is reconciled to interrupted (resumable)',
    staleStatus.status === 'interrupted' && staleStatus.exit_code === null && staleStatus.resumable === true,
    `status=${staleStatus.status} cause=${staleStatus.interrupt_cause}`,
  );
  const staleMeta = JSON.parse(fs.readFileSync(jobPaths(stale).meta, 'utf8'));
  check('reconcile records who finalized it', staleMeta.finalized_by === 'server-reconcile', staleMeta.finalized_by);

  // 3) path traversal / bad ids -------------------------------------------
  const traversal = parse(
    await client.callTool({ name: 'dsh_status', arguments: { job_id: '..\\..\\..\\Windows' } }),
  );
  check('path traversal job id is rejected', traversal.error?.includes('invalid job_id') === true, traversal.error);

  // 4) cancel an already finished job -------------------------------------
  const done = fakeStaleJob('cancelme');
  writeJsonAtomic(jobPaths(done).meta, {
    ...JSON.parse(fs.readFileSync(jobPaths(done).meta, 'utf8')),
    status: 'done',
    ended_at: nowIso(),
  });
  const cancelRes = parse(await client.callTool({ name: 'dsh_cancel', arguments: { job_id: done } }));
  check('cancel on a finished job is a no-op', cancelRes.status === 'done', cancelRes.message || cancelRes.status);

  // 5) condensation --------------------------------------------------------
  const longId = 'job-guardtest-long';
  const longPaths = jobPaths(longId);
  fs.mkdirSync(longPaths.dir, { recursive: true });
  created.push(longPaths.dir);
  const body = `Long introduction ${'x'.repeat(1500)}\n`;
  const handoff =
    '## Handoff Summary\n\n**Result:** the task succeeded.\n**What was done:** one step.\n' +
    '**Files affected:** C:\\temp\\a.txt\n**Evidence:** echo ok\n**Assumptions:** none.\n' +
    '**Not done:** none.\n**Decisions needed from the owner:** none.\n';
  fs.writeFileSync(longPaths.result, body + handoff, 'utf8');
  writeJsonAtomic(longPaths.meta, {
    job_id: longId,
    title: 'long result test',
    status: 'done',
    created_at: nowIso(),
    started_at: nowIso(),
    ended_at: nowIso(),
    exit_code: 0,
    result_path: longPaths.result,
  });
  const cond = parse(await client.callTool({ name: 'dsh_result', arguments: { job_id: longId, max_chars: 200 } }));
  check(
    'long result is condensed from the handoff section',
    cond.condensed === true && cond.condensed_by === 'existing-handoff-section',
    cond.condensed_by,
  );
  check('condensed text keeps the handoff heading', String(cond.result).startsWith('## Handoff Summary'), String(cond.result).slice(0, 30));
  check('full result path is returned', cond.result_path === longPaths.result, cond.result_path);

  const shortId = 'job-guardtest-short';
  const shortPaths = jobPaths(shortId);
  fs.mkdirSync(shortPaths.dir, { recursive: true });
  created.push(shortPaths.dir);
  fs.writeFileSync(shortPaths.result, 'A very short answer.', 'utf8');
  writeJsonAtomic(shortPaths.meta, {
    job_id: shortId,
    title: 'short result test',
    status: 'done',
    created_at: nowIso(),
    started_at: nowIso(),
    ended_at: nowIso(),
    exit_code: 0,
    result_path: shortPaths.result,
  });
  const notCondensed = parse(await client.callTool({ name: 'dsh_result', arguments: { job_id: shortId } }));
  check(
    'short result is returned verbatim',
    notCondensed.condensed === false && notCondensed.result === 'A very short answer.',
    null,
  );

  await client.close();

  const failed = results.filter((r) => !r.passed);
  console.log(`\n${results.length - failed.length}/${results.length} guard checks passed`);
  process.exitCode = failed.length === 0 ? 0 : 1;
}

main()
  .catch((error) => {
    console.error('FATAL', error);
    process.exitCode = 1;
  })
  .finally(() => {
    for (const dir of created) {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {
        /* ignore */
      }
    }
    try {
      fs.rmSync(TMP_ROOT, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    } catch {
      /* ignore */
    }
  });
