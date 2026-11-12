/**
 * Wakeel — tests for the four background-job ideas.
 *
 *   node test/test-ideas.mjs
 *
 * No model tokens are spent: every job runs `test-stub-dsh.mjs` as its DSH
 * entry point (via WAKEEL_DSH_ENTRY) in a throw-away jobs root under %TEMP%.
 * Three separate server.mjs processes are started and stopped:
 *   A. top level — progress fields, cwd lock, blocking wait;
 *   B. WAKEEL_JOB_ID + depth 2 — origin chain must refuse;
 *   C. WAKEEL_JOB_ID + depth 1 — nested start allowed, child depth = 2.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const STUB = path.join(HERE, 'test-stub-dsh.mjs');

const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-worker-ideas-'));
const JOBS = path.join(TMP_ROOT, 'jobs');
const CWD_A = path.join(TMP_ROOT, 'cwd-a');
const CWD_B = path.join(TMP_ROOT, 'cwd-b');
const CWD_C = path.join(TMP_ROOT, 'cwd-c');
const DUMP = path.join(TMP_ROOT, 'stub-env.json');
fs.mkdirSync(JOBS, { recursive: true });
for (const dir of [CWD_A, CWD_B, CWD_C]) fs.mkdirSync(dir, { recursive: true });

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

/**
 * Baseline env for every test server. The DSH_WORKER_JOB_ID/DEPTH markers are
 * stripped because this test itself may be running inside a real dsh-worker
 * job; each scenario adds them back deliberately when it needs them.
 */
function baseEnv() {
  const env = { ...process.env };
  delete env.DSH_WORKER_JOB_ID;
  delete env.DSH_WORKER_DEPTH;
  return {
    ...env,
    WAKEEL_HOME: TMP_ROOT,
    WAKEEL_DSH_ENTRY: STUB,
    WAKEEL_JOBS_DIR: JOBS,
    WAKEEL_LEDGER: path.join(TMP_ROOT, 'ledger.csv'),
    WAKEEL_NO_TOAST: '1',
    DSH_TEST_DUMP: DUMP,
  };
}

async function connect(extraEnv = {}) {
  delete process.env.DSH_WORKER_JOB_ID;
  delete process.env.DSH_WORKER_DEPTH;
  Object.assign(process.env, baseEnv(), extraEnv);
  const { connectInProcess } = await import('./test-harness.mjs');
  const { client } = await connectInProcess({ name: 'wakeel-ideas-test' });
  clients.push({ client });
  log(`server started env=${JSON.stringify(extraEnv)}`);
  return client;
}

async function closeServer(entry) {
  try {
    await entry.client.close();
    log('server stopped');
  } catch (error) {
    log(`server close error: ${error.message}`);
  }
}

async function call(client, name, args = {}) {
  const result = await client.callTool({ name, arguments: args });
  const payload = parse(result);
  if (result.isError === true) log(`<-- ${name} error: ${JSON.stringify(payload).slice(0, 600)}`);
  return { payload, isError: result.isError === true };
}

async function waitFor(client, jobId, predicate, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    const result = await client.callTool({ name: 'dsh_status', arguments: { job_id: jobId } });
    last = parse(result);
    if (predicate(last)) return last;
    await sleep(300);
  }
  return last;
}

function jobDirCount() {
  try {
    return fs.readdirSync(JOBS, { withFileTypes: true }).filter((entry) => entry.isDirectory()).length;
  } catch {
    return 0;
  }
}

async function dumpFor(jobId, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const dump = JSON.parse(fs.readFileSync(DUMP, 'utf8'));
      if (dump.job_id === jobId) return dump;
    } catch {
      /* not written yet */
    }
    await sleep(150);
  }
  return null;
}

/** Kill any stub job still alive, without relying on the MCP server. */
function killLeftovers() {
  for (const jobId of startedJobs) {
    const metaPath = path.join(JOBS, jobId, 'meta.json');
    let meta = null;
    try {
      meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
    } catch {
      continue;
    }
    for (const pid of [meta.runner_pid, meta.dsh_pid]) {
      if (!Number.isInteger(Number(pid)) || Number(pid) <= 0) continue;
      spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
    }
  }
}

async function main() {
  // ---------------------------------------------------------------- server A
  const client = await connect();

  const tools = await client.listTools();
  const startTool = tools.tools.find((tool) => tool.name === 'dsh_start');
  const props = startTool?.inputSchema?.properties ?? {};
  check(
    'schema: dsh_start exposes allow_shared_cwd and wait_seconds',
    Boolean(props.allow_shared_cwd) && Boolean(props.wait_seconds),
    Object.keys(props).join(','),
  );

  // ---- idea 1: structured progress --------------------------------------
  const progressTask =
    'Progress probe. STUB_TOOL_MS=700 STUB_HOLD_MS=5000 STUB_FINAL=STUB-DONE-PROGRESS';
  const progressStart = await call(client, 'dsh_start', {
    task: progressTask,
    cwd: CWD_A,
    title: 'progress probe',
    timeout_min: 1,
  });
  const progressId = progressStart.payload.job_id;
  if (progressId) startedJobs.push(progressId);
  check('progress: job started', progressStart.payload.status === 'running' && Boolean(progressId), progressId);

  const mid = await waitFor(
    client,
    progressId,
    (status) => status.step && status.step.turn === 1 && status.step.step === 2 && status.current_tool === 'read',
    15_000,
  );
  check('progress: step reports current turn/step', mid?.step?.turn === 1 && mid?.step?.step === 2, JSON.stringify(mid?.step));
  check('progress: current_tool is the pending tool call', mid?.current_tool === 'read', mid?.current_tool);
  check('progress: tool_calls counts both calls', mid?.tool_calls === 2, mid?.tool_calls);
  check('progress: tokens_so_far sums step_end usage', mid?.tokens_so_far === 15, mid?.tokens_so_far);
  check(
    'progress: last_activity is fresh',
    typeof mid?.last_activity === 'number' && mid.last_activity >= 0 && mid.last_activity <= 10,
    mid?.last_activity,
  );

  const listed = await call(client, 'dsh_status', {});
  const liveEntry = listed.payload.jobs?.find((job) => job.job_id === progressId);
  check(
    'progress: live job entry in dsh_status list carries progress',
    liveEntry?.step?.step === 2 && liveEntry?.tool_calls === 2 && liveEntry?.current_tool === 'read',
    JSON.stringify(liveEntry),
  );

  const topDump = await dumpFor(progressId);
  check(
    'origin: top-level child receives DSH_WORKER_DEPTH=1',
    topDump?.depth === '1' && topDump?.job_id === progressId,
    JSON.stringify(topDump),
  );

  const final = await waitFor(client, progressId, (status) => status.status !== 'running', 30_000);
  check('progress: job ends done', final?.status === 'done' && final?.exit_code === 0, `${final?.status}/${final?.exit_code}`);
  check('progress: final tokens_so_far is 40', final?.tokens_so_far === 40, final?.tokens_so_far);
  check('progress: current_tool cleared at the end', final?.current_tool === null, final?.current_tool);
  check('progress: last_activity null when finished', final?.last_activity === null, final?.last_activity);
  const progressResult = await call(client, 'dsh_result', { job_id: progressId });
  check(
    'progress: result text survived',
    String(progressResult.payload.result || '').includes('STUB-DONE-PROGRESS'),
    String(progressResult.payload.result || '').slice(0, 40),
  );

  // ---- idea 4: blocking wait --------------------------------------------
  const beganFast = Date.now();
  const fast = await call(client, 'dsh_start', {
    task: 'Blocking fast. STUB_TOOL_MS=150 STUB_HOLD_MS=900 STUB_FINAL=STUB-BLOCK-DONE',
    cwd: CWD_B,
    title: 'blocking fast',
    wait_seconds: 10,
    timeout_min: 1,
  });
  const fastSeconds = (Date.now() - beganFast) / 1000;
  if (fast.payload.job_id) startedJobs.push(fast.payload.job_id);
  check(
    'wait: finished job returns the dsh_result payload',
    fast.payload.status === 'done' && String(fast.payload.result || '').includes('STUB-BLOCK-DONE'),
    `status=${fast.payload.status}`,
  );
  check(
    'wait: payload has dsh_result fields',
    typeof fast.payload.result_path === 'string' &&
      typeof fast.payload.full_chars === 'number' &&
      fast.payload.condensed === false,
    `full_chars=${fast.payload.full_chars}`,
  );
  check('wait: returned before the 10 s budget', fastSeconds >= 0.5 && fastSeconds < 10, `${fastSeconds}s`);

  const beganSlow = Date.now();
  const slow = await call(client, 'dsh_start', {
    task: 'Blocking slow. STUB_TOOL_MS=150 STUB_HOLD_MS=8000 STUB_FINAL=STUB-BLOCK-LATE',
    cwd: CWD_A,
    title: 'blocking slow',
    wait_seconds: 1,
    timeout_min: 1,
  });
  const slowSeconds = (Date.now() - beganSlow) / 1000;
  const slowId = slow.payload.job_id;
  if (slowId) startedJobs.push(slowId);
  check(
    'wait: timeout returns the running status',
    slow.payload.status === 'running' && Boolean(slowId),
    `status=${slow.payload.status}`,
  );
  check('wait: actual wait is about the requested second', slowSeconds >= 0.9 && slowSeconds <= 4, `${slowSeconds}s`);
  const slowCancel = await call(client, 'dsh_cancel', { job_id: slowId });
  check('wait: slow job can still be cancelled', slowCancel.payload.status === 'cancelled', slowCancel.payload.status);

  // ---- idea 2: advisory cwd lock ----------------------------------------
  const lock = await call(client, 'dsh_start', {
    task: 'Lock holder. STUB_TOOL_MS=150 STUB_HOLD_MS=8000 STUB_FINAL=STUB-LOCK',
    cwd: CWD_B,
    title: 'lock holder',
    timeout_min: 1,
  });
  const lockId = lock.payload.job_id;
  if (lockId) startedJobs.push(lockId);
  check('cwd lock: holder job is running', lock.payload.status === 'running', lockId);

  const countBeforeRefusal = jobDirCount();
  const refused = await call(client, 'dsh_start', {
    task: 'must be refused by the cwd lock',
    cwd: CWD_B.toUpperCase(),
    timeout_min: 1,
  });
  check(
    'cwd lock: same path with different case is refused',
    refused.isError === true &&
      /busy/.test(String(refused.payload.error)) &&
      String(refused.payload.error).includes(lockId),
    String(refused.payload.error).slice(0, 120),
  );
  check(
    'cwd lock: refusal returns the conflicting job',
    refused.payload.locked_by === lockId && refused.payload.cwd?.toUpperCase() === CWD_B.toUpperCase(),
    refused.payload.locked_by,
  );
  check('cwd lock: refusal creates no job folder', jobDirCount() === countBeforeRefusal, `${countBeforeRefusal}`);

  const shared = await call(client, 'dsh_start', {
    task: 'Shared cwd. STUB_TOOL_MS=150 STUB_HOLD_MS=3000 STUB_FINAL=STUB-SHARED',
    cwd: CWD_B.toUpperCase(),
    title: 'shared cwd',
    allow_shared_cwd: true,
    timeout_min: 1,
  });
  const sharedId = shared.payload.job_id;
  if (sharedId) startedJobs.push(sharedId);
  check('cwd lock: allow_shared_cwd=true bypasses the lock', shared.payload.status === 'running', sharedId);
  await call(client, 'dsh_cancel', { job_id: sharedId });

  await call(client, 'dsh_cancel', { job_id: lockId });
  const released = await call(client, 'dsh_start', {
    task: 'After release. STUB_TOOL_MS=100 STUB_HOLD_MS=500 STUB_FINAL=STUB-RELEASED',
    cwd: CWD_B,
    title: 'after release',
    timeout_min: 1,
  });
  const releasedId = released.payload.job_id;
  if (releasedId) startedJobs.push(releasedId);
  check('cwd lock: released as soon as the owner job ends', released.payload.status === 'running', releasedId);
  await call(client, 'dsh_cancel', { job_id: releasedId });

  await closeServer(clients[0]);

  // ---------------------------------------------------------------- server B
  const blockedClient = await connect({ DSH_WORKER_JOB_ID: 'job-parent-sim', DSH_WORKER_DEPTH: '2' });
  const countBeforeNestedRefusal = jobDirCount();
  const blocked = await call(blockedClient, 'dsh_start', {
    task: 'nested start must be refused',
    cwd: CWD_C,
    timeout_min: 1,
  });
  check(
    'origin guard: depth 2 start from inside a job is refused',
    blocked.isError === true && /Origin-chain guard/.test(String(blocked.payload.error)),
    String(blocked.payload.error).slice(0, 120),
  );
  check(
    'origin guard: refusal names parent job, depth and limit',
    blocked.payload.parent_job_id === 'job-parent-sim' &&
      blocked.payload.worker_depth === 2 &&
      blocked.payload.max_depth === 2,
    JSON.stringify({
      parent: blocked.payload.parent_job_id,
      depth: blocked.payload.worker_depth,
      max: blocked.payload.max_depth,
    }),
  );
  check('origin guard: refusal creates no job folder', jobDirCount() === countBeforeNestedRefusal, null);
  await closeServer(clients[1]);

  // ---------------------------------------------------------------- server C
  const nestedClient = await connect({ DSH_WORKER_JOB_ID: 'job-parent-sim', DSH_WORKER_DEPTH: '1' });
  const nested = await call(nestedClient, 'dsh_start', {
    task: 'Nested allowed. STUB_TOOL_MS=150 STUB_HOLD_MS=2500 STUB_FINAL=STUB-NESTED',
    cwd: CWD_C,
    title: 'nested allowed',
    timeout_min: 1,
  });
  const nestedId = nested.payload.job_id;
  if (nestedId) startedJobs.push(nestedId);
  check('origin guard: depth 1 start from inside a job is allowed', nested.payload.status === 'running', nestedId);
  const nestedDump = await dumpFor(nestedId);
  check(
    'origin guard: child receives parent depth + 1 (=2)',
    nestedDump?.depth === '2' && nestedDump?.job_id === nestedId,
    JSON.stringify(nestedDump),
  );
  check(
    'origin guard: meta records the chain',
    (() => {
      try {
        const meta = JSON.parse(fs.readFileSync(path.join(JOBS, nestedId, 'meta.json'), 'utf8'));
        return meta.worker_depth === 2 && meta.parent_job_id === 'job-parent-sim';
      } catch {
        return false;
      }
    })(),
    null,
  );
  await call(nestedClient, 'dsh_cancel', { job_id: nestedId });
  await closeServer(clients[2]);

  log(`SUMMARY passed=${results.filter((r) => r.passed).length}/${results.length} tmp=${TMP_ROOT}`);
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
    await sleep(500);
    try {
      fs.rmSync(TMP_ROOT, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    } catch (error) {
      log(`cleanup warning: ${error.message}`);
    }
    const failed = results.filter((result) => !result.passed);
    const summary = {
      finished_at: new Date().toISOString(),
      total: results.length,
      passed: results.length - failed.length,
      failed: failed.map((result) => result.name),
      results,
    };
    process.stdout.write(`\n${JSON.stringify(summary, null, 2)}\n`);
    if (failed.length > 0) process.exitCode = 1;
  });
