/**
 * Wakeel — resilience tests (v1.5.0).
 *
 *   node test/test-resilience.mjs
 *
 * No model tokens: every job runs test-stub-dsh.mjs as its DSH entry point in
 * a throw-away jobs root under %TEMP%. Covers:
 *   1. a network/API failure becomes waiting_network, then a manual resume
 *      completes and carries the original task, progress.md and event digest;
 *   2. a killed runner becomes interrupted, then resumes;
 *   3. a lid pause is labelled explicitly and does not consume an attempt;
 *   4. the 3-attempt cap refuses a fourth run and finalizes the source;
 *   5. no resume while offline;
 *   6. the watchdog is a no-op offline and resumes automatically online;
 *   7. every resumed job gets its own ledger row with resumed_from.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const STUB = path.join(HERE, 'test-stub-dsh.mjs');
const WATCHDOG = path.join(HERE, '..', 'src', 'wakeel-watchdog.mjs');

const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'wakeel-resilience-'));
const JOBS = path.join(TMP_ROOT, 'jobs');
const LEDGER = path.join(TMP_ROOT, 'ledger.csv');
const DUMP = path.join(TMP_ROOT, 'stub-env.json');
const CWD_A = path.join(TMP_ROOT, 'cwd-a');
const CWD_B = path.join(TMP_ROOT, 'cwd-b');
const CWD_LID = path.join(TMP_ROOT, 'cwd-lid');
const CWD_LIMIT = path.join(TMP_ROOT, 'cwd-limit');
const CWD_OFFLINE = path.join(TMP_ROOT, 'cwd-offline');
const CWD_PROGRESS = path.join(TMP_ROOT, 'cwd-progress');
const CWD_WATCHDOG = path.join(TMP_ROOT, 'cwd-watchdog');
fs.mkdirSync(JOBS, { recursive: true });
for (const dir of [CWD_A, CWD_B, CWD_LID, CWD_LIMIT, CWD_OFFLINE, CWD_PROGRESS, CWD_WATCHDOG]) {
  fs.mkdirSync(dir, { recursive: true });
}

const lines = [];
const results = [];
const clients = [];
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function log(...args) {
  const line = `[${new Date().toISOString()}] ${args.join(' ')}`;
  lines.push(line);
  process.stdout.write(`${line}\n`);
}

function check(name, passed, detail = null) {
  results.push({ name, passed: Boolean(passed), detail });
  log(`${passed ? 'PASS' : 'FAIL'}  ${name}${detail !== null ? ` — ${detail}` : ''}`);
}

function parse(result) {
  try {
    return JSON.parse(result?.content?.[0]?.text ?? '');
  } catch {
    return { raw: result?.content?.[0]?.text };
  }
}

function baseEnv() {
  const env = { ...process.env };
  delete env.DSH_WORKER_JOB_ID;
  delete env.DSH_WORKER_DEPTH;
  return {
    ...env,
    WAKEEL_HOME: TMP_ROOT,
    WAKEEL_DSH_ENTRY: STUB,
    WAKEEL_JOBS_DIR: JOBS,
    WAKEEL_LEDGER: LEDGER,
    WAKEEL_NO_TOAST: '1',
    DSH_TEST_DUMP: DUMP,
  };
}

async function connect(extraEnv = {}) {
  delete process.env.DSH_WORKER_JOB_ID;
  delete process.env.DSH_WORKER_DEPTH;
  Object.assign(process.env, baseEnv(), extraEnv);
  const { connectInProcess } = await import('./test-harness.mjs');
  const { client } = await connectInProcess({ name: 'wakeel-resilience-test' });
  clients.push({ client });
  return client;
}

async function call(client, name, args = {}) {
  const result = await client.callTool({ name, arguments: args });
  const payload = parse(result);
  if (result.isError === true) log(`<-- ${name} error: ${JSON.stringify(payload).slice(0, 700)}`);
  return { payload, isError: result.isError === true };
}

async function waitForStatus(client, jobId, accepted, timeoutMs = 30_000) {
  if (typeof jobId !== 'string' || !jobId) return null;
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    const result = await client.callTool({ name: 'dsh_status', arguments: { job_id: jobId } });
    last = parse(result);
    if (accepted.includes(last.status)) return last;
    await sleep(150);
  }
  return last;
}

function readJson(file, fallback = null) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

function writeJson(file, value) {
  fs.writeFileSync(file, JSON.stringify(value, null, 2) + '\n', 'utf8');
}

function jobDir(id) {
  return path.join(JOBS, id);
}

let serial = 0;

/**
 * Create a synthetic intermediate job, used where killing a real runner or
 * waiting for a power event would be slow or unsafe.
 */
function fakeJob({ status, cause = null, attempt = 1, cwd, suffix, category = 'code', timeoutMin = 60, role = null, progress = null, events = 0 }) {
  serial += 1;
  const id = `job-restest-${suffix}-${serial}`;
  const dir = jobDir(id);
  fs.mkdirSync(dir, { recursive: true });
  const now = new Date().toISOString();
  const meta = {
    job_id: id,
    title: `resilience ${suffix}`,
    category,
    model: 'deepseek-flash',
    status,
    created_at: new Date(Date.now() - 600_000).toISOString(),
    started_at: new Date(Date.now() - 600_000).toISOString(),
    ended_at: status === 'running' ? null : now,
    exit_code: null,
    timeout_min: timeoutMin,
    task_cwd: cwd,
    profile: 'headless',
    task_path: path.join(dir, 'task.txt'),
    user_task_path: path.join(dir, 'user-task.txt'),
    stdout_path: path.join(dir, 'stdout.log'),
    stderr_path: path.join(dir, 'stderr.log'),
    result_path: path.join(dir, 'result.md'),
    meta_path: path.join(dir, 'meta.json'),
    tokens: null,
    session_id: null,
    worker_depth: 1,
    attempt,
    root_job_id: id,
    ...(role
      ? {
          role,
          permission_mode: 'workspace-write',
          category_source: 'role',
          role_template_path: path.join(HERE, '..', 'roles', 'executor.md'),
          role_overlay_path: path.join(dir, 'role-overlay.yml'),
        }
      : {}),
    ...(cause
      ? {
          interrupt_cause: cause,
          paused: cause === 'lid_hibernate' || cause === 'sleep',
          interrupt_evidence: 'test fixture',
        }
      : {}),
    ...(status === 'waiting_network'
      ? {
          network_failure: { isNetwork: true, code: 'TRANSPORT' },
          network_failed_at: now,
          resume_deadline: new Date(Date.now() + 120 * 60_000).toISOString(),
        }
      : {}),
  };
  writeJson(path.join(dir, 'meta.json'), meta);
  fs.writeFileSync(path.join(dir, 'task.txt'), `## Save Protocol\n\nfixture\n`, 'utf8');
  fs.writeFileSync(path.join(dir, 'user-task.txt'), `original task for ${suffix} STUB_TOOL_MS=30 STUB_HOLD_MS=30\n`, 'utf8');
  const eventLines = [];
  for (let index = 1; index <= events; index += 1) {
    eventLines.push(JSON.stringify({ type: 'status', phase: 'step_start', turn: 1, step: index }));
  }
  if (events > 0) {
    eventLines.push(JSON.stringify({ type: 'tool_call', callId: 'last-call', tool: 'pwsh', input: { command: 'EVENT-MARKER-LAST' } }));
  }
  fs.writeFileSync(path.join(dir, 'stdout.log'), eventLines.join('\n') + (eventLines.length ? '\n' : ''), 'utf8');
  if (progress) {
    const wakeelDir = path.join(cwd, '.wakeel');
    fs.mkdirSync(wakeelDir, { recursive: true });
    fs.writeFileSync(path.join(wakeelDir, 'progress.md'), progress, 'utf8');
  }
  return { id, dir, meta };
}

async function main() {
  process.env.WAKEEL_HOME = TMP_ROOT;
  process.env.WAKEEL_JOBS_DIR = JOBS;
  process.env.WAKEEL_LEDGER = LEDGER;
  const wakeel = await import('../src/wakeel.mjs');
  const ledger = await import('../src/ledger.mjs');
  const { notifyTelegram } = await import('../src/job-lib.mjs');
  const { loadSettings } = await import('../src/settings.mjs');

  /* ------------------------------------------------ A. unit-level checks */
  check('telegram: the optional hook is disabled by default', loadSettings().notify.telegram === false, loadSettings().notify.telegram);
  check(
    'telegram: a disabled hook attempts no send',
    notifyTelegram('x', 'y', { notify: { telegram: false, telegram_command: 'notifier', telegram_args: [] } }) === false,
    null,
  );
  const net = wakeel.classifyNetworkFailure({
    meta: {},
    parsed: { failure: { code: 'TRANSPORT', message: 'DeepSeek Messages transport failed' } },
  });
  check('network: DSH TRANSPORT code is classified as network', net?.isNetwork === true, net?.code);
  const netText = wakeel.classifyNetworkFailure({
    meta: {},
    parsed: { failure: { message: 'fetch failed: getaddrinfo ENOTFOUND api.deepseek.com' } },
  });
  check('network: ENOTFOUND/fetch failed text is classified', netText?.isNetwork === true, netText?.matched?.join(','));
  const auth = wakeel.classifyNetworkFailure({
    meta: {},
    parsed: { failure: { code: 'AUTH', message: 'invalid api key' } },
  });
  check('network: AUTH is not misclassified as network', auth === null, String(auth));

  const lidFake = wakeel.detectInterruptCause({
    sinceIso: '2026-11-11T09:00:00.000Z',
    now: Date.parse('2026-11-11T12:00:00.000Z'),
    rows: [
      { time: '2026-11-11T10:00:00.000Z', id: 42, provider: 'Microsoft-Windows-Kernel-Power', message: 'The system is entering sleep. Sleep Reason: Button or Lid', data: '' },
      { time: '2026-11-11T11:00:00.000Z', id: 107, provider: 'Microsoft-Windows-Kernel-Power', message: '', data: '' },
    ],
  });
  check('events: Kernel-Power 42 with lid reason -> lid_hibernate', lidFake.cause === 'lid_hibernate', lidFake.evidence);
  const powerFake = wakeel.detectInterruptCause({
    sinceIso: '2026-11-11T09:00:00.000Z',
    now: Date.parse('2026-11-11T12:00:00.000Z'),
    rows: [{ time: '2026-11-11T10:30:00.000Z', id: 41, provider: 'Microsoft-Windows-Kernel-Power', message: '', data: '' }],
  });
  check('events: Kernel-Power 41 -> power_loss', powerFake.cause === 'power_loss', powerFake.evidence);

  check(
    'attempts: attempt 3 cannot resume normally',
    wakeel.resumeEligibility({ status: 'interrupted', attempt: 3 }).eligible === false,
    JSON.stringify(wakeel.resumeEligibility({ status: 'interrupted', attempt: 3 })),
  );
  check(
    'attempts: a lid pause at attempt 3 does not consume a fourth attempt',
    wakeel.resumeEligibility({ status: 'interrupted', attempt: 3, interrupt_cause: 'lid_hibernate' }).eligible === true,
    JSON.stringify(wakeel.resumeEligibility({ status: 'interrupted', attempt: 3, interrupt_cause: 'lid_hibernate' })),
  );

  const client = await connect({ WAKEEL_NET_PROBE: 'online' });

  /* ------------------------------------- B. network failure then resume */
  const failOnce = path.join(TMP_ROOT, 'fail-once.marker');
  const networkStart = await call(client, 'dsh_start', {
    task:
      `network resilience probe STUB_TOOL_MS=30 STUB_HOLD_MS=30 ` +
      `STUB_ERROR="fetch failed: getaddrinfo ENOTFOUND api.deepseek.com" STUB_ERROR_CODE=TRANSPORT ` +
      `STUB_ERROR_ONCE=${failOnce}`,
    title: 'resilience network probe',
    cwd: CWD_A,
    category: 'code',
    timeout_min: 5,
  });
  const networkId = networkStart.payload.job_id;
  const networkFinal = await waitForStatus(client, networkId, ['waiting_network', 'failed', 'done'], 30_000);
  check('network: failed DSH run becomes waiting_network', networkFinal.status === 'waiting_network', networkFinal.status);
  check(
    'network: status is labelled as a temporary network stop',
    networkFinal.status_label === 'Paused by a network interruption',
    networkFinal.status_label,
  );
  check('network: network_failure evidence is recorded', networkFinal.network_failure?.isNetwork === true, JSON.stringify(networkFinal.network_failure));

  const networkResume = await call(client, 'dsh_resume', { job_id: networkId });
  check('network: dsh_resume creates a new job', networkResume.isError === false && Boolean(networkResume.payload.new_job_id), networkResume.payload.new_job_id);
  check('network: resumed job attempt is 2', networkResume.payload.attempt === 2, networkResume.payload.attempt);
  const networkChild = networkResume.payload.new_job_id;
  const networkChildFinal = await waitForStatus(client, networkChild, ['done', 'failed', 'timeout', 'cancelled'], 30_000);
  check('network: resumed job completes with the stub', networkChildFinal.status === 'done', networkChildFinal.status);
  const networkTask = fs.readFileSync(path.join(jobDir(networkChild), 'task.txt'), 'utf8');
  check('network: resume task carries the resume header', networkTask.includes('## Resume after network interruption'), null);
  check(
    'network: resume task carries the exact continuation instruction',
    networkTask.includes('Do not redo completed work; verify the last stage quickly, then continue.'),
    null,
  );
  check('network: resume task carries the original task', networkTask.includes('network resilience probe'), null);
  const networkSourceMeta = readJson(path.join(jobDir(networkId), 'meta.json'));
  check('network: source job becomes resumed and links forward', networkSourceMeta.status === 'resumed' && networkSourceMeta.resumed_to === networkChild, `${networkSourceMeta.status}->${networkSourceMeta.resumed_to}`);
  const networkChildMeta = readJson(path.join(jobDir(networkChild), 'meta.json'));
  check(
    'network: child keeps cwd/category/timeout and records resumed_from',
    networkChildMeta.task_cwd === CWD_A &&
      networkChildMeta.category === 'code' &&
      networkChildMeta.timeout_min === 5 &&
      networkChildMeta.resumed_from === networkId,
    JSON.stringify({ cwd: networkChildMeta.task_cwd, category: networkChildMeta.category, timeout: networkChildMeta.timeout_min, from: networkChildMeta.resumed_from }),
  );

  /* ------------------------------------------- C. killed runner resume */
  // Fixture instead of taskkill: a running record whose owner PID is gone and
  // whose log has no completed turn is exactly what a killed runner leaves.
  const killJob = fakeJob({ status: 'running', cwd: CWD_B, suffix: 'kill' });
  const killId = killJob.id;
  const killFinal = await call(client, 'dsh_status', { job_id: killId });
  check(
    'kill: dead runner is reconciled to interrupted',
    killFinal.payload.status === 'interrupted',
    `${killFinal.payload.status}/${killFinal.payload.interrupt_cause}`,
  );
  check('kill: interrupted job is resumable', killFinal.payload.resumable === true, killFinal.payload.resumable);
  const killResume = await call(client, 'dsh_resume', { job_id: killId });
  check('kill: interrupted job resumes', killResume.isError === false && Boolean(killResume.payload.new_job_id), killResume.payload.message || killResume.payload.new_job_id);
  if (killResume.payload.new_job_id) {
    const killChild = killResume.payload.new_job_id;
    const killChildFinal = await waitForStatus(client, killChild, ['done', 'failed', 'timeout'], 30_000);
    check('kill: resumed job completes', killChildFinal?.status === 'done', killChildFinal?.status);
    const killChildMeta = readJson(path.join(jobDir(killChild), 'meta.json'));
    check(
      'kill: resumed job records attempt 2 and the source id',
      killChildMeta?.attempt === 2 && killChildMeta?.resumed_from === killId,
      `${killChildMeta?.attempt}/${killChildMeta?.resumed_from}`,
    );
  }

  /* -------------------------------------------- D. lid pause, no attempt */
  const lidJob = fakeJob({ status: 'interrupted', cause: 'lid_hibernate', attempt: 3, cwd: CWD_LID, suffix: 'lid' });
  const lidStatus = await call(client, 'dsh_status', { job_id: lidJob.id });
  check(
    'lid: status shows the explicit pause wording',
    lidStatus.payload.status_label === 'Paused by closing the lid' && lidStatus.payload.paused === true,
    `${lidStatus.payload.status_label}/${lidStatus.payload.paused}`,
  );
  const lidResume = await call(client, 'dsh_resume', { job_id: lidJob.id });
  check(
    'lid: resume is allowed at attempt 3 and keeps the attempt number',
    lidResume.isError === false && lidResume.payload.attempt === 3 && lidResume.payload.pause_resume === true,
    JSON.stringify({ attempt: lidResume.payload.attempt, pause: lidResume.payload.pause_resume }),
  );
  const lidChild = lidResume.payload.new_job_id;
  const lidChildFinal = await waitForStatus(client, lidChild, ['done', 'failed', 'timeout'], 30_000);
  check('lid: resumed job completes', lidChildFinal.status === 'done', lidChildFinal.status);
  check('lid: successor attempt stays 3', readJson(path.join(jobDir(lidChild), 'meta.json')).attempt === 3, null);

  /* ---------------------------------------------- E. 3-attempt hard cap */
  const limitJob = fakeJob({ status: 'waiting_network', attempt: 3, cwd: CWD_LIMIT, suffix: 'limit' });
  const limitResume = await call(client, 'dsh_resume', { job_id: limitJob.id });
  check(
    'limit: a fourth attempt is refused',
    limitResume.isError === true && String(limitResume.payload.error || '').includes('exhausted'),
    limitResume.payload.error,
  );
  const limitMeta = readJson(path.join(jobDir(limitJob.id), 'meta.json'));
  check('limit: exhausted source becomes failed', limitMeta.status === 'failed', limitMeta.status);

  /* ------------------------------------------- F. no resume when offline */
  const offlineJob = fakeJob({ status: 'waiting_network', attempt: 1, cwd: CWD_OFFLINE, suffix: 'offline' });
  const offlineClient = await connect({ WAKEEL_NET_PROBE: 'offline' });
  const offlineResume = await call(offlineClient, 'dsh_resume', { job_id: offlineJob.id });
  check(
    'offline: resume is refused with a clear message',
    offlineResume.isError === true && String(offlineResume.payload.error || '').includes('No connection'),
    offlineResume.payload.error,
  );
  const offlineMeta = readJson(path.join(jobDir(offlineJob.id), 'meta.json'));
  check('offline: source job is untouched', offlineMeta.status === 'waiting_network' && !offlineMeta.resumed_to, `${offlineMeta.status}/${offlineMeta.resumed_to}`);
  // Remove it from the online watchdog's candidate set for the next step.
  writeJson(path.join(jobDir(offlineJob.id), 'meta.json'), { ...offlineMeta, status: 'failed', note: 'test cleanup' });
  process.env.WAKEEL_NET_PROBE = 'online';

  /* -------------------------------- G. progress.md and role are passed */
  const progressText =
    '# Task progress\n\n- **Completed stages:** PROGRESS-MARKER-42\n- **Current stage:** writing the report\n- **Next stage:** review\n- **Files changed:** C:\\temp\\a.md\n- **Assumptions:** none\n';
  const progressJob = fakeJob({
    status: 'interrupted',
    cause: 'power_loss',
    attempt: 1,
    cwd: CWD_PROGRESS,
    suffix: 'progress',
    category: 'files',
    timeoutMin: 77,
    role: 'executor',
    progress: progressText,
    events: 50,
  });
  const progressResume = await call(client, 'dsh_resume', { job_id: progressJob.id });
  check('progress: interrupted job resumes', progressResume.isError === false, progressResume.payload.message || progressResume.payload.new_job_id);
  check('progress: resume reports that progress.md was used', progressResume.payload.progress_used === true, progressResume.payload.progress_used);
  const progressChild = progressResume.payload.new_job_id;
  const progressTask = fs.readFileSync(path.join(jobDir(progressChild), 'task.txt'), 'utf8');
  check('progress: progress.md content is handed to the new task', progressTask.includes('PROGRESS-MARKER-42'), null);
  check('progress: last-40-events digest is handed to the new task', progressTask.includes('EVENT-MARKER-LAST') && progressTask.includes('## Last 40 log events'), null);
  check('progress: role template is preserved', progressTask.startsWith('# Role: Executor'), progressTask.slice(0, 20));
  const progressChildMeta = readJson(path.join(jobDir(progressChild), 'meta.json'));
  check(
    'progress: cwd/category/timeout/role are preserved',
    progressChildMeta.task_cwd === CWD_PROGRESS &&
      progressChildMeta.category === 'files' &&
      progressChildMeta.timeout_min === 77 &&
      progressChildMeta.role === 'executor',
    JSON.stringify({ cwd: progressChildMeta.task_cwd, category: progressChildMeta.category, timeout: progressChildMeta.timeout_min, role: progressChildMeta.role }),
  );
  check('progress: role overlay is regenerated for the new job', fs.existsSync(progressChildMeta.role_overlay_path), progressChildMeta.role_overlay_path);
  const progressFinal = await waitForStatus(client, progressChild, ['done', 'failed', 'timeout'], 30_000);
  check('progress: resumed role job completes', progressFinal.status === 'done', progressFinal.status);

  /* ----------------------------------------------- H. watchdog online/offline */
  const watchdogJob = fakeJob({ status: 'waiting_network', attempt: 1, cwd: CWD_WATCHDOG, suffix: 'watchdog' });
  const watchdogEnv = { ...baseEnv(), WAKEEL_NET_PROBE: 'offline' };
  const offlineRun = spawnSync(process.execPath, [WATCHDOG], { cwd: HERE, env: watchdogEnv, stdio: 'ignore', windowsHide: true, timeout: 60_000 });
  check('watchdog: offline run exits cleanly', offlineRun.status === 0, `${offlineRun.status}`);
  const logAfterOffline = fs.existsSync(path.join(JOBS, 'watchdog.log')) ? fs.readFileSync(path.join(JOBS, 'watchdog.log'), 'utf8') : '';
  check('watchdog: offline run writes a log line and resumes nothing', logAfterOffline.includes('offline') && logAfterOffline.includes('no job touched'), logAfterOffline.split(/\r?\n/).filter(Boolean).slice(-2).join(' | '));
  check('watchdog: offline run leaves the job waiting', readJson(path.join(jobDir(watchdogJob.id), 'meta.json')).status === 'waiting_network', null);

  const onlineRun = spawnSync(process.execPath, [WATCHDOG], {
    cwd: HERE,
    env: { ...baseEnv(), WAKEEL_NET_PROBE: 'online' },
    stdio: 'ignore',
    windowsHide: true,
    timeout: 60_000,
  });
  check('watchdog: online run exits cleanly', onlineRun.status === 0, `${onlineRun.status}`);
  const watchdogLog = fs.existsSync(path.join(JOBS, 'watchdog.log')) ? fs.readFileSync(path.join(JOBS, 'watchdog.log'), 'utf8') : '';
  check('watchdog: online run logs the automatic resume', watchdogLog.includes(`resumed=${watchdogJob.id}->`), watchdogLog.split(/\r?\n/).filter(Boolean).slice(-1)[0]);
  const watchdogMeta = readJson(path.join(jobDir(watchdogJob.id), 'meta.json'));
  check('watchdog: source job links to the auto-created resume job', watchdogMeta.status === 'resumed' && Boolean(watchdogMeta.resumed_to), `${watchdogMeta.status}/${watchdogMeta.resumed_to}`);
  if (watchdogMeta.resumed_to) {
    const watchdogChildFinal = await waitForStatus(client, watchdogMeta.resumed_to, ['done', 'failed', 'timeout'], 30_000);
    check('watchdog: auto-resumed job completes', watchdogChildFinal.status === 'done', watchdogChildFinal.status);
  }

  /* --------------------------------------------------- I. ledger rows */
  const rows = ledger.readLedger(LEDGER);
  const ledgerChild = rows.find((row) => row.job_id === networkChild);
  const ledgerSource = rows.find((row) => row.job_id === networkId);
  check('ledger: resumed job has its own row', Boolean(ledgerChild), ledgerChild?.job_id);
  check('ledger: resumed_from points to the source job', ledgerChild?.resumed_from === networkId, ledgerChild?.resumed_from);
  check('ledger: source job has its own row with status resumed', ledgerSource?.status === 'resumed', ledgerSource?.status);
  check('ledger: the new column is present at the end', ledger.LEDGER_COLUMNS[ledger.LEDGER_COLUMNS.length - 1] === 'resumed_from', ledger.LEDGER_COLUMNS.join(','));
  check(
    'ledger: every row has the full 17-column header',
    ledgerChild && ledgerSource && Object.keys(ledgerChild).length === ledger.LEDGER_COLUMNS.length,
    Object.keys(ledgerChild || {}).length,
  );

  for (const entry of clients) {
    try {
      await entry.client.close();
    } catch {
      /* ignore */
    }
  }

  const failed = results.filter((result) => !result.passed);
  const summary = { passed: results.length - failed.length, total: results.length, tmp: TMP_ROOT };
  log(`SUMMARY ${JSON.stringify(summary)}`);
  process.exitCode = failed.length === 0 ? 0 : 1;
}

main().catch((error) => {
  log(`FATAL ${error && error.stack ? error.stack : String(error)}`);
  process.exitCode = 1;
});
