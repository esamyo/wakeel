/**
 * Wakeel — detached job runner (data plane).
 *
 * The MCP server starts one of these per job and immediately forgets it:
 *   node job-runner.mjs <jobDir>
 * It spawns `dsh --profile headless --json -` with the task text on stdin,
 * streams stdout/stderr into the job folder, enforces the timeout, writes the
 * final status into meta.json, and fires the completion toast. Because every
 * fact lives on disk, the MCP server (or the Claude app) can restart without
 * losing a running job.
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import {
  jobPaths,
  readJson,
  writeJsonAtomic,
  parseEvents,
  resolveDshBin,
  profileName,
  notify,
  nowIso,
  minutesBetween,
  killTree,
  summarizeProgress,
  readTailText,
  copyProgressToJob,
  DEFAULT_CWD,
} from './job-lib.mjs';
import { appendLedgerSafe, TERMINAL_STATUSES } from './ledger.mjs';
import { buildDshArgs, buildDshEnv } from './roles.mjs';
import { classifyNetworkFailure, NETWORK_RESUME_WINDOW_MINUTES } from './wakeel.mjs';
import { loadSettings, settingInt } from './settings.mjs';

const jobDir = process.argv[2];
if (!jobDir) {
  process.stderr.write('job-runner: missing job directory argument\n');
  process.exit(2);
}

const jobId = path.basename(jobDir);
const paths = jobPaths(jobId);

/**
 * Ledger errors belong to the job's stderr.log: the runner is started with
 * stdio ignored, so process.stderr would disappear. They never affect status.
 */
function ledgerLog(message) {
  try {
    fs.appendFileSync(paths.stderr, message, 'utf8');
  } catch {
    /* nothing else to do; the ledger must not break the job */
  }
}

/** Read-modify-write the job meta record. */
function patchMeta(patch) {
  const current = readJson(paths.meta, {}) || {};
  const next = { ...current, ...patch };
  writeJsonAtomic(paths.meta, next);
  return next;
}

let finalized = false;

/** Fold the run into result.md and meta.json, then notify. Runs at most once. */
function finalize({ status, exitCode, timedOut = false, spawnError = null }) {
  if (finalized) return;
  finalized = true;
  let parsed = {
    sessionId: null,
    finalText: '',
    reason: null,
    errorMessage: null,
    failure: null,
    usage: null,
    events: [],
  };
  try {
    parsed = parseEvents(fs.readFileSync(paths.stdout, 'utf8'));
  } catch {
    /* no stdout yet */
  }
  const stderrText = readTailText(paths.stderr, 65_536);

  let effective = status;
  if (fs.existsSync(paths.cancelFlag)) effective = 'cancelled';
  else if (timedOut) effective = 'timeout';
  else if (spawnError || (typeof exitCode === 'number' && exitCode !== 0)) effective = 'failed';

  // 1.5.0: a provider/network failure is a pause, not a terminal failure. The
  // watchdog resumes it when the connection is back, within the window.
  const network = effective === 'failed' ? classifyNetworkFailure({ meta, parsed, stderrText }) : null;
  if (network) effective = 'waiting_network';

  const placeholders = {
    cancelled: 'The job was cancelled by the manager before producing a final answer. Full logs: stdout.log and stderr.log.',
    timeout: 'The job exceeded its timeout and was killed before producing a final answer. Full logs: stdout.log and stderr.log.',
    failed: 'The job failed before producing a final answer. See stderr.log and stdout.log.',
    waiting_network:
      'Paused by a network or API interruption. The job is preserved and will be resumed automatically ' +
      'when the connection returns. See stderr.log and stdout.log for details.',
    done: 'The job ended without a final text answer. See stdout.log.',
  };
  const resultText =
    parsed.finalText ||
    (spawnError ? `DSH failed to start: ${spawnError}` : '') ||
    parsed.errorMessage ||
    placeholders[effective] ||
    placeholders.failed;
  try {
    fs.writeFileSync(paths.result, resultText.endsWith('\n') ? resultText : resultText + '\n', 'utf8');
  } catch {
    /* the folder vanished */
  }

  // Checkpoint copy: the job folder keeps the last progress.md even if the
  // working directory is later changed or removed.
  const progressPath = copyProgressToJob(meta.task_cwd, paths.dir);

  const ended = nowIso();
  const patch = {
    status: effective,
    ended_at: ended,
    duration_seconds: Math.round(minutesBetween(meta.started_at || meta.created_at, ended) * 60),
    exit_code: typeof exitCode === 'number' ? exitCode : null,
    reason: parsed.reason || null,
    session_id: parsed.sessionId || meta.session_id || null,
    tokens: parsed.usage || null,
    result_path: paths.result,
    attempt: Number(meta.attempt) > 0 ? Number(meta.attempt) : 1,
    ...(progressPath ? { progress_path: progressPath } : {}),
    ...(network
      ? {
          network_failure: network,
          network_failed_at: ended,
          resume_deadline: new Date(
            Date.now() +
              settingInt(loadSettings().watchdog?.network_resume_window_minutes, NETWORK_RESUME_WINDOW_MINUTES) * 60_000,
          ).toISOString(),
        }
      : {}),
  };
  if (spawnError) patch.error = String(spawnError);
  if (!meta.finalized_by) patch.finalized_by = 'job-runner';

  // Write the ledger row before publishing the terminal status. A reader that
  // sees done/failed/timeout/cancelled is then guaranteed to find the row.
  // waiting_network is intermediate: no row until it resumes or expires.
  const toolCalls = summarizeProgress(parsed.events || []).tool_calls;
  const next = { ...meta, ...patch };
  if (TERMINAL_STATUSES.has(effective)) {
    appendLedgerSafe(jobId, next, { toolCalls, model: next.model, log: ledgerLog });
  }
  const saved = patchMeta(patch);

  const title = saved.title || jobId;
  const minutes = minutesBetween(saved.started_at || saved.created_at, ended);
  const labels = {
    done: 'DeepSeek job finished',
    failed: 'DeepSeek job failed',
    cancelled: 'DeepSeek job cancelled',
    timeout: 'DeepSeek job timed out',
    waiting_network: 'Paused by a network interruption',
  };
  notify(`${labels[effective] || 'DeepSeek job finished'}: ${title}`, `${jobId} — ${minutes} min — ${effective}`);
  process.exit(0);
}

// The task file is opened later as the child's stdin, but fail early if it is
// missing or unreadable so the job gets a clear error instead of a spawn error.
try {
  fs.accessSync(paths.task, fs.constants.R_OK);
} catch (error) {
  process.stderr.write(`job-runner: cannot read task.txt: ${error.message}\n`);
  process.exit(2);
}

const meta = readJson(paths.meta, {}) || {};

// A cancel can land between dsh_start returning and this process starting.
// Honour the flag before touching meta.json, otherwise the runner would
// overwrite "cancelled" with "running" and the job would keep burning credit.
if (fs.existsSync(paths.cancelFlag)) {
  const ended = nowIso();
  const saved = patchMeta({
    status: 'cancelled',
    ended_at: ended,
    duration_seconds: Math.round(minutesBetween(meta.started_at || meta.created_at, ended) * 60),
    exit_code: null,
    finalized_by: 'job-runner',
    note: 'cancel requested before the job runner started',
  });
  appendLedgerSafe(jobId, saved, { toolCalls: 0, log: ledgerLog });
  process.exit(0);
}

const timeoutMinutes = Number(meta.timeout_min) > 0 ? Number(meta.timeout_min) : 60;
const cwd = meta.task_cwd && fs.existsSync(meta.task_cwd) ? meta.task_cwd : DEFAULT_CWD;
const dshBin = resolveDshBin();

const stdoutFd = fs.openSync(paths.stdout, 'a');
const stderrFd = fs.openSync(paths.stderr, 'a');

if (!fs.existsSync(dshBin)) {
  fs.writeSync(stderrFd, `job-runner: DSH entry not found at ${dshBin}\n`);
  fs.closeSync(stdoutFd);
  fs.closeSync(stderrFd);
  finalize({ status: 'failed', exitCode: null, spawnError: `DSH entry not found at ${dshBin}` });
  process.exit(0);
}

patchMeta({
  status: 'running',
  runner_pid: process.pid,
  started_at: meta.started_at || nowIso(),
  dsh_bin: dshBin,
  profile: profileName(),
  worker_depth: Number(meta.worker_depth) >= 0 ? Number(meta.worker_depth) : 1,
  parent_job_id: meta.parent_job_id || process.env.DSH_WORKER_JOB_ID || null,
});

// Close the window between the check above and the meta write.
if (fs.existsSync(paths.cancelFlag)) {
  const ended = nowIso();
  const saved = patchMeta({
    status: 'cancelled',
    ended_at: ended,
    exit_code: null,
    finalized_by: 'job-runner',
    note: 'cancel requested during job startup',
  });
  appendLedgerSafe(jobId, saved, { toolCalls: 0, log: ledgerLog });
  fs.closeSync(stdoutFd);
  fs.closeSync(stderrFd);
  process.exit(0);
}

// Role jobs must never run without their pinned overlay: a missing overlay
// would silently fall back to the profile's full-access mode.
const roleMode = meta.role ? meta.permission_mode || null : null;
const overlayPath = meta.role && meta.role_overlay_path ? meta.role_overlay_path : null;
if (meta.role && (!roleMode || !overlayPath || !fs.existsSync(overlayPath))) {
  const message =
    `job-runner: role ${meta.role} requires a permission overlay; ` +
    `role_overlay_path=${overlayPath || '(missing)'} permission_mode=${roleMode || '(missing)'}`;
  try {
    fs.writeSync(stderrFd, message + '\n');
  } catch {
    /* ignore */
  }
  fs.closeSync(stdoutFd);
  fs.closeSync(stderrFd);
  finalize({ status: 'failed', exitCode: null, spawnError: message });
  process.exit(0);
}

const dshArgs = buildDshArgs({
  dshBin,
  profile: profileName(),
  overlayPath,
  // 1.5.0: continue the persisted DSH session on resume. `dsh --profile
  // headless --help` documents --session-id as adopting an existing Session,
  // including on resume. The value is validated before it reaches argv.
  sessionId:
    typeof meta.resume_session_id === 'string' && /^session-[A-Za-z0-9._-]+$/.test(meta.resume_session_id)
      ? meta.resume_session_id
      : null,
});

// The task text is passed as a file descriptor on stdin instead of a Node pipe.
// Besides removing pipe-buffer limits on large tasks, this keeps the child
// launch working on locked-down Windows hosts that forbid named pipes.
const taskFd = fs.openSync(paths.task, 'r');
let child;
try {
  child = spawn(process.execPath, dshArgs, {
    cwd,
    detached: false,
    windowsHide: true,
    stdio: [taskFd, stdoutFd, stderrFd],
    env: buildDshEnv({
      baseEnv: {
        ...process.env,
        // Job-scoped markers. Jobs are one-shot: never inherit an interactive
        // UI expectation, and expose the origin chain for nesting guards.
        DSH_WORKER_JOB_ID: jobId,
        DSH_WORKER_DEPTH: String(Number(meta.worker_depth) >= 0 ? Number(meta.worker_depth) : 1),
      },
      roleMode,
    }),
  });
} catch (error) {
  fs.closeSync(taskFd);
  fs.closeSync(stdoutFd);
  fs.closeSync(stderrFd);
  finalize({ status: 'failed', exitCode: null, spawnError: error.message });
  process.exit(0);
}
fs.closeSync(taskFd);

patchMeta({ dsh_pid: child.pid });

child.on('error', (error) => {
  try {
    fs.writeSync(stderrFd, `job-runner: spawn error: ${error.message}\n`);
  } catch {
    /* ignore */
  }
  finalize({ status: 'failed', exitCode: null, spawnError: error.message });
});

const timeoutMs = timeoutMinutes * 60_000;
let timingOut = false;
const timer = setTimeout(async () => {
  // Set before taskkill: the child's exit event can arrive while killTree is
  // still running, and it must not finalize the job as "failed" first.
  timingOut = true;
  try {
    fs.writeSync(stderrFd, `job-runner: timeout after ${timeoutMinutes} min, killing the process tree\n`);
  } catch {
    /* ignore */
  }
  await killTree(child.pid);
  finalize({ status: 'timeout', exitCode: null, timedOut: true });
}, timeoutMs);

child.on('exit', (code, signal) => {
  clearTimeout(timer);
  try {
    fs.closeSync(stdoutFd);
    fs.closeSync(stderrFd);
  } catch {
    /* already closed */
  }
  if (signal) {
    try {
      fs.appendFileSync(paths.stderr, `\njob-runner: child terminated by signal ${signal}\n`, 'utf8');
    } catch {
      /* ignore */
    }
  }
  // The timeout path owns finalization once it has started.
  if (timingOut) return;
  finalize({ status: code === 0 ? 'done' : 'failed', exitCode: code });
});
