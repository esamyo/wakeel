/**
 * Wakeel — shared job helpers.
 *
 * One job = one folder on disk:  <JOBS_ROOT>/<job_id>/
 *   task.txt     the exact task text handed to DSH (user task + mandatory suffix)
 *   stdout.log   raw NDJSON run events (dsh --profile headless --json)
 *   stderr.log   DSH diagnostics (reasoning stream, model listing, errors)
 *   result.md    the final answer extracted from stdout.log
 *   meta.json    status / times / exit code / token usage / paths
 *   cancel.requested  marker file, present only after a cancel request
 *
 * The folder is the single source of truth: the MCP server and the detached
 * job runner never share memory, so the server can restart at any time.
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { loadSettings } from './settings.mjs';
import { DEFAULT_CWD, JOBS_ROOT, resolveDshBin, profileName } from './config.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));

/** Re-exported for modules and tests that only import the job helpers. */
export { DEFAULT_CWD, JOBS_ROOT, resolveDshBin, profileName };
/** Hard cap on simultaneously running jobs. */
export const MAX_CONCURRENT = 3;
/** Default per-job timeout in minutes. */
export const DEFAULT_TIMEOUT_MIN = 60;
/**
 * Maximum DSH_WORKER_DEPTH a job may have. A `dsh_start` issued from inside a
 * job at depth >= MAX_WORKER_DEPTH is refused, which stops the chain
 * Claude -> DSH -> DSH -> ... before it burns credit silently.
 */
export const MAX_WORKER_DEPTH = 2;

/** The mandatory suffix appended to every task handed to DSH. */
export const HANDOFF_SUFFIX =
  'When finished, end your answer with a section titled ## Handoff Summary using exactly: ' +
  'Result / What was done / Files affected (paths) / Evidence (commands and output) / ' +
  'Assumptions / Not done / Decisions needed from the owner.';

/** Heading of the fixed checkpoint protocol added to every dsh_start task. */
export const SAVE_PROTOCOL_HEADING = '## Save Protocol';

/**
 * The fixed checkpoint protocol (1.5.0). It is appended to every task, with or
 * without a role, so DSH keeps a resumable checkpoint under the working
 * directory. Read-only roles (باحث/مراجع) must not write files, so their
 * resume source is the event log only; the sentence is part of the protocol.
 */
export const SAVE_PROTOCOL = `${SAVE_PROTOCOL_HEADING}

This is a fixed protocol: do not delete it or shorten it. After completing each
stage of the task, and before starting the next one, update the file
\`.wakeel/progress.md\` inside the current working directory (cwd) using this shape:

- **Completed stages:** a short list of what is actually done.
- **Current stage:** what you are working on now.
- **Next stage:** the next concrete step.
- **Files changed:** absolute paths, or "none".
- **Assumptions:** what you assumed but the brief did not establish.

Use plain English and update the file after every stage, not only at the end.
Read-only roles (researcher and reviewer) must not write this file; their resume
source is the run log only.`;

/** Synchronous short sleep for the atomic-write retry loop. */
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

/**
 * Write JSON atomically (temp file + rename) so readers never see half a file.
 *
 * On Windows, `rename` over a destination that a reader has open without
 * FILE_SHARE_DELETE fails with EPERM, even though the reader is only reading.
 * The MCP server reads meta.json on every dsh_status while the detached runner
 * writes it, so a single attempt could crash the runner at startup (observed as
 * "runner exited before start"). Retry briefly, then fall back to a direct
 * write rather than losing the job's status.
 */
export function writeJsonAtomic(file, value) {
  const body = JSON.stringify(value, null, 2) + '\n';
  const temp = `${file}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  fs.writeFileSync(temp, body, 'utf8');
  let lastError = null;
  for (let attempt = 0; attempt < 12; attempt += 1) {
    try {
      fs.renameSync(temp, file);
      return;
    } catch (error) {
      lastError = error;
      if (!['EPERM', 'EACCES', 'EBUSY', 'EIO'].includes(error.code)) break;
      sleepSync(10 + attempt * 15);
    }
  }
  try {
    fs.writeFileSync(file, body, 'utf8');
  } catch {
    try {
      fs.rmSync(temp, { force: true });
    } catch {
      /* ignore */
    }
    throw lastError || new Error(`cannot write ${file}`);
  }
  try {
    fs.rmSync(temp, { force: true });
  } catch {
    /* ignore */
  }
}

/** @returns {any} parsed JSON, or `fallback` when the file is missing/corrupt. */
export function readJson(file, fallback = null) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

/** Paths inside one job folder. */
export function jobPaths(jobId) {
  const dir = path.join(JOBS_ROOT, jobId);
  return {
    dir,
    task: path.join(dir, 'task.txt'),
    userTask: path.join(dir, 'user-task.txt'),
    progress: path.join(dir, 'progress.md'),
    stdout: path.join(dir, 'stdout.log'),
    stderr: path.join(dir, 'stderr.log'),
    result: path.join(dir, 'result.md'),
    meta: path.join(dir, 'meta.json'),
    cancelFlag: path.join(dir, 'cancel.requested'),
  };
}

/** Read the last `bytes` of a text file without loading a huge log. */
export function readTailText(file, bytes = 65_536) {
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const stat = fs.fstatSync(fd);
    const length = Math.max(0, Math.min(bytes, stat.size));
    if (length === 0) return '';
    const buffer = Buffer.alloc(length);
    fs.readSync(fd, buffer, 0, length, stat.size - length);
    return buffer.toString('utf8');
  } catch {
    return '';
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        /* ignore */
      }
    }
  }
}

/**
 * Copy `<cwd>\.wakeel\progress.md` into the job folder, when it exists.
 * The runner calls this at end/interruption; the job folder copy is what a
 * resume reads, so it survives a deleted or changed working directory.
 * @returns {string|null} the absolute job-folder path, or null when absent
 */
export function copyProgressToJob(taskCwd, jobDir) {
  const source = path.join(String(taskCwd || ''), '.wakeel', 'progress.md');
  const target = path.join(jobDir, 'progress.md');
  try {
    if (!fs.existsSync(source)) return null;
    const text = fs.readFileSync(source, 'utf8');
    if (!text.trim()) return null;
    fs.writeFileSync(target, text, 'utf8');
    return target;
  } catch {
    return null;
  }
}

/** Read the progress checkpoint of a job: job-folder copy first, then cwd. */
export function readProgressForJob(meta, jobDir) {
  const candidates = [path.join(jobDir, 'progress.md')];
  if (meta && meta.task_cwd) candidates.push(path.join(meta.task_cwd, '.wakeel', 'progress.md'));
  for (const file of candidates) {
    try {
      const text = fs.readFileSync(file, 'utf8');
      if (text.trim()) return { text, path: file };
    } catch {
      /* try the next location */
    }
  }
  return { text: '', path: null };
}

/** Validate a job id so a caller cannot escape the jobs folder. */
export function safeJobId(jobId) {
  if (typeof jobId !== 'string') return null;
  const trimmed = jobId.trim();
  if (!/^[A-Za-z0-9._-]{4,80}$/.test(trimmed)) return null;
  return trimmed;
}

/** @returns {any} meta.json of one job, or null when the job does not exist. */
export function readMeta(jobId) {
  return readJson(jobPaths(jobId).meta, null);
}

/** @returns {Array<{jobId: string, dir: string, meta: any}>} every known job, newest first. */
export function listJobs() {
  let entries = [];
  try {
    entries = fs.readdirSync(JOBS_ROOT, { withFileTypes: true });
  } catch {
    return [];
  }
  const jobs = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const meta = readJson(path.join(JOBS_ROOT, entry.name, 'meta.json'), null);
    if (!meta) continue;
    jobs.push({ jobId: entry.name, dir: path.join(JOBS_ROOT, entry.name), meta });
  }
  jobs.sort((a, b) => String(b.meta.created_at).localeCompare(String(a.meta.created_at)));
  return jobs;
}

/** Whether a PID is alive (EPERM still means "exists, owned by someone else"). */
export function isPidAlive(pid) {
  const numeric = Number(pid);
  if (!Number.isInteger(numeric) || numeric <= 0) return false;
  try {
    process.kill(numeric, 0);
    return true;
  } catch (error) {
    return error && error.code === 'EPERM';
  }
}

/**
 * A running job whose owner process is gone stays "running" on disk forever, so
 * every read reconciles it first. A job younger than 60 s without a recorded
 * runner PID is still considered alive (the runner writes its PID on startup).
 * @returns {string} the effective status of one meta record
 */
export function effectiveStatus(meta) {
  if (!meta) return 'failed';
  if (meta.status !== 'running') return meta.status;
  if (isPidAlive(meta.runner_pid)) return 'running';
  if (!meta.runner_pid && Date.now() - Date.parse(meta.created_at) < 60_000) return 'running';
  return 'stale';
}

/**
 * Canonical form of a working directory for lock comparison: absolute,
 * symlink-resolved when possible, no trailing separator, and lower-cased on
 * Windows so `C:\Work` and `c:\work\` collide (as they do on disk).
 * @param {string} input raw cwd
 * @returns {string} comparable key ('' when input is empty)
 */
export function normalizeCwd(input) {
  const raw = String(input || '').trim();
  if (!raw) return '';
  let resolved;
  try {
    resolved = path.resolve(raw);
  } catch {
    return raw.toLowerCase();
  }
  try {
    resolved = fs.realpathSync.native(resolved);
  } catch {
    /* path may not exist (a job meta can point at a deleted folder) */
  }
  if (process.platform === 'win32') resolved = resolved.toLowerCase();
  return resolved.replace(/[\\/]+$/, '');
}

/**
 * Depth of the current worker chain, read from the environment inherited from
 * the parent job. A top-level MCP server (Claude Desktop) has no marker, so 0.
 * @param {NodeJS.ProcessEnv} env
 * @returns {number} non-negative integer
 */
export function workerDepth(env = process.env) {
  const value = Number(env.DSH_WORKER_DEPTH);
  return Number.isInteger(value) && value >= 0 ? value : 0;
}

/** @param {NodeJS.ProcessEnv} env @returns {string|null} id of the job that spawned this server */
export function currentJobId(env = process.env) {
  const value = env.DSH_WORKER_JOB_ID;
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : null;
}

/** ISO timestamp for "now" (local clock, ISO shape). */
export function nowIso() {
  return new Date().toISOString();
}

/** Whole minutes between two ISO timestamps, rounded to one decimal. */
export function minutesBetween(fromIso, toIso) {
  const from = Date.parse(fromIso);
  const to = toIso ? Date.parse(toIso) : Date.now();
  if (Number.isNaN(from) || Number.isNaN(to)) return 0;
  return Math.max(0, Math.round(((to - from) / 60_000) * 10) / 10);
}

/**
 * Parse the NDJSON event stream written by `dsh --profile headless --json`.
 * @param {string} text raw stdout.log contents
 */
export function parseEvents(text) {
  const events = [];
  const lines = String(text || '').split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('{')) continue;
    try {
      events.push(JSON.parse(trimmed));
    } catch {
      /* a partially flushed line; ignore it */
    }
  }
  let sessionId = null;
  let finalText = '';
  let reason = null;
  let errorMessage = null;
  let failure = null;
  let lastText = '';
  const usage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 0 };
  for (const event of events) {
    if (event.type === 'session' && event.sessionId) sessionId = event.sessionId;
    if (event.type === 'text' && typeof event.text === 'string') lastText = event.text;
    if (event.type === 'error' && typeof event.message === 'string') {
      errorMessage = event.message;
      // The headless runner emits a terminal {type:"error"} for an unexpected
      // direct-driver failure. Keep it as failure evidence for classification.
      failure = { message: event.message, code: null };
    }
    if (event.type === 'status' && event.phase === 'step_end' && event.usage) {
      for (const key of Object.keys(usage)) {
        const value = Number(event.usage[key]);
        if (Number.isFinite(value)) usage[key] += value;
      }
    }
    if (event.type === 'status' && event.phase === 'turn_end' && event.reason?.kind === 'error') {
      failure = event.reason.error || failure;
    }
    if (event.type === 'final') {
      if (typeof event.text === 'string' && event.text !== '') finalText = event.text;
      if (event.reason) reason = event.reason;
      if (event.reason?.kind === 'error') failure = event.reason.error || failure;
    }
  }
  if (!finalText) finalText = lastText;
  return { events, sessionId, finalText, reason, errorMessage, failure, usage };
}

/** Total tokens of one step_end usage block, preferring the reported total. */
function usageTotal(usage) {
  const total = Number(usage?.totalTokens);
  if (Number.isFinite(total)) return total;
  const parts = ['inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens'];
  return parts.reduce((sum, key) => {
    const value = Number(usage?.[key]);
    return sum + (Number.isFinite(value) ? value : 0);
  }, 0);
}

/**
 * Turn the raw NDJSON events into the compact progress fields shown by
 * dsh_status. All values are derived from the log; nothing extra is written.
 *
 * @param {Array<any>} events parsed NDJSON events, in file order
 * @returns {{step: {turn: number|null, step: number|null}|null, current_tool: string|null,
 *            tool_calls: number, tokens_so_far: number}}
 */
export function summarizeProgress(events) {
  let turn = null;
  let step = null;
  let toolCalls = 0;
  let tokens = 0;
  /** callId -> tool name, in call order; tool_result removes the entry. */
  const pendingTools = new Map();

  for (const event of events) {
    if (event.type === 'status') {
      if (event.phase === 'step_start' || event.phase === 'step_end') {
        const eventTurn = Number(event.turn);
        const eventStep = Number(event.step);
        if (Number.isFinite(eventTurn)) turn = eventTurn;
        if (Number.isFinite(eventStep)) step = eventStep;
      }
      if (event.phase === 'step_end' && event.usage) tokens += usageTotal(event.usage);
    } else if (event.type === 'tool_call' && event.callId) {
      toolCalls += 1;
      pendingTools.set(String(event.callId), typeof event.tool === 'string' ? event.tool : null);
    } else if (event.type === 'tool_result' && event.callId) {
      pendingTools.delete(String(event.callId));
    }
  }

  const stillRunningTools = [...pendingTools.values()];
  return {
    step: turn === null && step === null ? null : { turn, step },
    current_tool: stillRunningTools.length > 0 ? stillRunningTools[stillRunningTools.length - 1] : null,
    tool_calls: toolCalls,
    tokens_so_far: tokens,
  };
}

/**
 * Extract the delivered handoff section (`## Handoff Summary`) if the task
 * produced one.
 * @param {string} text full result text
 * @returns {string|null} the section including its heading, or null
 */
export function extractHandoff(text) {
  const source = String(text || '');
  const pattern = /^#{1,4}\s*Handoff Summary\s*$/gim;
  let match = null;
  let current = null;
  while ((current = pattern.exec(source)) !== null) match = current;
  if (!match) return null;
  return source.slice(match.index).trim();
}

/** The seven-point handoff shape required from every condensed result. */
export const HANDOFF_SHAPE = [
  'Result',
  'What was done',
  'Files affected (paths)',
  'Evidence (commands and output)',
  'Assumptions',
  'Not done',
  'Decisions needed from the owner',
];

/**
 * Build the exact task text given to DSH: the user task, the fixed checkpoint
 * protocol, then the mandatory seven-point handoff suffix.
 *
 * The protocol is inserted before an existing handoff section when the caller
 * already supplied one, so the terminal deliverable still comes last. A caller
 * that already carries the protocol does not get a second copy.
 */
export function buildTaskText(userTask) {
  let text = String(userTask || '').trim();
  if (!text.includes(SAVE_PROTOCOL_HEADING)) {
    const handoffIndex = text.indexOf('## Handoff Summary');
    text =
      handoffIndex >= 0
        ? `${text.slice(0, handoffIndex).trimEnd()}\n\n${SAVE_PROTOCOL}\n\n${text.slice(handoffIndex)}`
        : `${text}\n\n${SAVE_PROTOCOL}`;
  }
  if (!text.includes('## Handoff Summary')) text = `${text}\n\n${HANDOFF_SUFFIX}`;
  return text.endsWith('\n') ? text : `${text}\n`;
}

/** Create a sortable job id: job-YYYYMMDD-HHMMSS-xxxx. */
export function newJobId() {
  const now = new Date();
  const pad = (value) => String(value).padStart(2, '0');
  const stamp =
    `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-` +
    `${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  const suffix = Math.random().toString(16).slice(2, 6);
  return `job-${stamp}-${suffix}`;
}

/**
 * Fire a Windows toast without BurntToast: Windows PowerShell 5.1 projects the
 * WinRT toast API directly.
 *
 * Two deliberate choices, both verified on this machine:
 *  - the payload travels in a temporary UTF-8 JSON file, because PowerShell 5.1
 *    corrupts -File argument binding for values with spaces, em dashes or Arabic;
 *  - the call is synchronous (spawnSync, 15 s cap), because a detached async
 *    child dies with its parent's console before the toast is shown, which made
 *    the notification silently disappear on job end.
 * A toast failure never affects the job outcome.
 * @returns {boolean} whether the toast was shown
 */
export function notify(title, body, { aumid = 'Wakeel.Notify', appName = 'Wakeel' } = {}) {
  const settings = loadSettings();
  const toastEnabled = settings.notify?.windows !== false && process.env.WAKEEL_NO_TOAST !== '1';
  let shown = false;
  const script = path.join(HERE, 'toast.ps1');
  if (toastEnabled && fs.existsSync(script)) {
    const requestFile = path.join(process.env.TEMP || HERE, `wakeel-toast-${process.pid}-${Date.now()}.json`);
    try {
      fs.writeFileSync(requestFile, JSON.stringify({ title, body, aumid, appName }), 'utf8');
      const result = spawnSync(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden',
          '-File', script, '-RequestFile', requestFile],
        { encoding: 'utf8', windowsHide: true, timeout: 15_000 },
      );
      shown = result.status === 0 && String(result.stdout || '').includes('toast shown');
    } catch {
      shown = false;
    } finally {
      try {
        fs.rmSync(requestFile, { force: true });
      } catch {
        /* ignore */
      }
    }
  }
  notifyTelegram(title, body, settings);
  return shown;
}

/**
 * Optional Telegram hook through an external notifier command. It is disabled
 * by default (`notify.telegram=false`) and never fires unless the owner turns
 * it on in settings. The call is fire-and-forget with no window and no output;
 * a missing CLI or a failed send cannot affect the job.
 * @returns {boolean} whether a send was attempted
 */
export function notifyTelegram(title, body, settings = loadSettings()) {
  const telegram = settings?.notify || {};
  if (telegram.telegram !== true) return false;
  const command = String(telegram.telegram_command || '').trim();
  const template = Array.isArray(telegram.telegram_args) ? telegram.telegram_args : [];
  if (!command || template.length === 0) return false;
  const text = `${title}\n${body}`;
  const args = template.map((value) => String(value).replaceAll('{title}', String(title)).replaceAll('{text}', text));
  try {
    const child = spawn(command, args, {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
      ...(telegram.command_cwd ? { cwd: String(telegram.command_cwd) } : {}),
    });
    child.on('error', () => {});
    child.unref();
    return true;
  } catch {
    return false;
  }
}

/** Kill a process and its whole tree on Windows. @returns {Promise<number>} taskkill exit code */
export function killTree(pid) {
  return new Promise((resolve) => {
    const numeric = Number(pid);
    if (!Number.isInteger(numeric) || numeric <= 0) return resolve(1);
    try {
      const child = spawn('taskkill', ['/PID', String(numeric), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
      });
      child.on('error', () => resolve(1));
      child.on('exit', (code) => resolve(code ?? 0));
    } catch {
      resolve(1);
    }
  });
}

