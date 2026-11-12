/**
 * Wakeel — resilience engine (v1.5.0).
 *
 * One module owns the whole recovery loop so the MCP tool `dsh_resume`, the
 * detached runner, the server reconciler and `wakeel-watchdog.mjs` all take the
 * same decisions:
 *
 *   - classify a failed DSH run as a network/API interruption (`waiting_network`)
 *     using the structured failure codes and message text DSH actually emits;
 *   - classify a dead runner as `interrupted` and derive the cause from Windows
 *     power/boot events since the job started (power loss, lid/sleep, reboot,
 *     crash);
 *   - build a resume job that carries the original role/cwd/category/timeout,
 *     the saved progress.md and the last 40 events, and continues the persisted
 *     DSH session with `--session-id` when that is possible;
 *   - cap real attempts at 3, never counting a lid/sleep pause;
 *   - probe the network without an API key and append one line to
 *     `jobs\watchdog.log` per watchdog run.
 *
 * A recovery problem must never change a job's outcome by itself: every
 * notification, ledger or probe failure is contained here.
 */
import fs from 'node:fs';
import path from 'node:path';
import https from 'node:https';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  JOBS_ROOT,
  MAX_CONCURRENT,
  jobPaths,
  readMeta,
  readJson,
  writeJsonAtomic,
  listJobs,
  effectiveStatus,
  isPidAlive,
  normalizeCwd,
  parseEvents,
  summarizeProgress,
  nowIso,
  minutesBetween,
  readTailText,
  copyProgressToJob,
  readProgressForJob,
  newJobId,
  buildTaskText,
  notify,
} from './job-lib.mjs';
import { appendLedgerSafe, TERMINAL_STATUSES } from './ledger.mjs';
import {
  composeRoleTask,
  readRoleTemplate,
  writeRoleOverlay,
  permissionModeForRole,
} from './roles.mjs';
import { loadSettings, settingInt } from './settings.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const EVENTS_SCRIPT = path.join(HERE, 'wakeel-events.ps1');

/** Real execution attempts allowed per job; the first run is attempt 1. */
export const RESUME_LIMIT = 3;
/** A network-failed job stays eligible for automatic resume for this long. */
export const NETWORK_RESUME_WINDOW_MINUTES = 120;

/**
 * Stable DSH failure codes that mean "the provider could not be reached or
 * answered 429/5xx". Taken from @deepseek-ai/dsh-llm (DEFAULT_RETRYABLE_CODES
 * and the DeepSeek adapter classifier), not guessed.
 */
export const NETWORK_ERROR_CODES = Object.freeze(['TRANSPORT', 'TIMEOUT', 'RATE_LIMIT', 'SERVER']);

/**
 * Text fallback for transports that surface as Node/undici messages instead of
 * a structured DSH code. `fetch failed` is explicitly documented by dsh-llm as
 * the undici wrapper text; the system error names are Node's DNS/TCP errors.
 */
export const NETWORK_TEXT_PATTERNS = Object.freeze([
  'ENOTFOUND',
  'ECONNRESET',
  'ETIMEDOUT',
  'EAI_AGAIN',
  'ECONNREFUSED',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'socket hang up',
  'fetch failed',
  'network is unreachable',
  'getaddrinfo',
]);

const NETWORK_TEXT_RE = new RegExp(
  `(${NETWORK_TEXT_PATTERNS.map((item) => item.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})`,
  'i',
);

/** Human label for each interruption cause. */
export const INTERRUPT_LABELS = Object.freeze({
  power_loss: 'power loss',
  lid_hibernate: 'lid close',
  sleep: 'system sleep',
  reboot: 'system reboot',
  crash: 'runner crash',
});

/** Status label shown by dsh_status and notifications. */
export function statusLabel(meta, status = meta?.status) {
  if (status === 'waiting_network') return 'Paused by a network interruption';
  if (status === 'interrupted') {
    if (meta?.interrupt_cause === 'lid_hibernate') return 'Paused by closing the lid';
    if (meta?.interrupt_cause === 'sleep') return 'Paused by system sleep';
    return `Job interrupted: ${INTERRUPT_LABELS[meta?.interrupt_cause] || 'unknown cause'}`;
  }
  if (status === 'resumed') return 'Resumed as a new job';
  if (status === 'done') return 'Done';
  if (status === 'failed') return 'Failed';
  if (status === 'timeout') return 'Timed out';
  if (status === 'cancelled') return 'Cancelled';
  if (status === 'running') return 'Running';
  return status || 'Unknown';
}

/** Short reason used in the resume header. */
export function resumeReasonLabel(meta) {
  if (meta?.status === 'waiting_network') return 'network interruption';
  return INTERRUPT_LABELS[meta?.interrupt_cause] || 'runner stop';
}

/**
 * Classify a failed run as a network/API interruption.
 * Structured DSH codes win; textual Node/undici patterns are the fallback.
 * @returns {{isNetwork: true, code: string|null, evidence: string}|null}
 */
export function classifyNetworkFailure({ meta, parsed, stderrText = '' }) {
  const failure = parsed?.failure || null;
  const code = String(failure?.code || '').trim().toUpperCase();
  const codeMatch = NETWORK_ERROR_CODES.includes(code) || /^HTTP_5\d\d$/.test(code);

  const blobs = [failure?.message, parsed?.errorMessage, meta?.error, stderrText]
    .filter((value) => typeof value === 'string' && value.trim() !== '');
  const text = blobs.join('\n');
  const textMatch = NETWORK_TEXT_RE.test(text);
  const rateLimit = /\bHTTP[ _-]?429\b|\b429\b|rate[ _-]?limit|too many requests/i.test(text);
  const provider5xx =
    /api\.deepseek\.com[^\n]{0,160}\b5\d\d\b|\b5\d\d\b[^\n]{0,120}api\.deepseek\.com/i.test(text);

  if (!codeMatch && !textMatch && !rateLimit && !provider5xx) return null;
  const matched = [
    codeMatch ? `code=${code}` : null,
    textMatch ? 'transport-text' : null,
    rateLimit ? '429/rate-limit' : null,
    provider5xx ? 'provider-5xx' : null,
  ].filter(Boolean);
  return {
    isNetwork: true,
    code: code || null,
    matched,
    evidence: text.replace(/\s+/g, ' ').slice(0, 400),
  };
}

/* --------------------------------------------------------- Windows events */

function readWindowsEvents() {
  if (process.platform !== 'win32') return [];
  if (process.env.WAKEEL_EVENTS_FAKE) {
    try {
      const fake = JSON.parse(process.env.WAKEEL_EVENTS_FAKE);
      return Array.isArray(fake) ? fake : [];
    } catch {
      return [];
    }
  }
  if (!fs.existsSync(EVENTS_SCRIPT)) return [];
  const result = spawnSync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden', '-File', EVENTS_SCRIPT],
    { encoding: 'utf8', windowsHide: true, timeout: 25_000, maxBuffer: 8 * 1024 * 1024 },
  );
  const rows = [];
  for (const line of String(result.stdout || '').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('{')) continue;
    try {
      const row = JSON.parse(trimmed);
      if (row && row.time) rows.push(row);
    } catch {
      /* a partial line from a killed PowerShell */
    }
  }
  return rows;
}

/**
 * Derive the most likely interruption cause from Windows System events since
 * the job started. Priority: power loss, then an orderly reboot, then a
 * lid/button sleep, then an application sleep, else a plain crash.
 * @returns {{cause: string, evidence: string, event_time: string|null}}
 */
export function detectInterruptCause({ sinceIso, now = Date.now(), rows = null } = {}) {
  const since = Date.parse(sinceIso || '') || now - 24 * 60 * 60 * 1000;
  const lower = since - 5 * 60_000; // clock/event rounding grace
  const all = rows || readWindowsEvents();
  const relevant = all
    .filter((row) => {
      const at = Date.parse(row.time);
      return Number.isFinite(at) && at >= lower && at <= now + 60_000;
    })
    .sort((a, b) => String(a.time).localeCompare(String(b.time)));

  const first = (ids) => relevant.find((row) => ids.includes(Number(row.id))) || null;

  const power = first([41, 6008]);
  if (power) {
    return {
      cause: 'power_loss',
      evidence: `event=${power.id} provider=${power.provider} at=${power.time}`,
      event_time: power.time,
    };
  }
  const reboot = first([1074, 6006]);
  if (reboot) {
    return {
      cause: 'reboot',
      evidence: `event=${reboot.id} provider=${reboot.provider} at=${reboot.time}`,
      event_time: reboot.time,
    };
  }
  const sleep = first([42]);
  if (sleep) {
    const text = `${sleep.message || ''} ${sleep.data || ''}`;
    const lid = /Button or Lid|Lid|غطاء|زر أو غطاء/i.test(text);
    const wake =
      relevant.find(
        (row) =>
          Date.parse(row.time) >= Date.parse(sleep.time) &&
          (Number(row.id) === 107 || (Number(row.id) === 1 && /Power-Troubleshooter/i.test(String(row.provider)))),
      ) || null;
    return {
      cause: lid ? 'lid_hibernate' : 'sleep',
      evidence: `event=42 sleep_reason=${lid ? 'Button or Lid' : 'other'} wake=${wake ? `${wake.id}@${wake.time}` : 'not-recorded'}`,
      event_time: sleep.time,
    };
  }
  return { cause: 'crash', evidence: 'no power/boot event in the job window', event_time: null };
}

/* ------------------------------------------------------------- reconciling */

function writeResultPlaceholder(paths, text) {
  try {
    fs.writeFileSync(paths.result, text.endsWith('\n') ? text : `${text}\n`, 'utf8');
  } catch {
    /* the folder vanished */
  }
}

function ledgerLogFor(paths) {
  return (message) => {
    try {
      fs.appendFileSync(paths.stderr, message, 'utf8');
    } catch {
      /* the ledger must not break recovery */
    }
  };
}

/**
 * Fold a job whose runner PID disappeared into a truthful intermediate state.
 * A completed final becomes `done`; a network failure becomes
 * `waiting_network`; anything else becomes `interrupted` with a Windows-derived
 * cause. Only `done` is terminal, so no ledger row is written for a job that
 * still has a chance to resume.
 */
export function reconcileStaleJob(jobId) {
  const meta = readMeta(jobId);
  if (!meta) return null;
  if (effectiveStatus(meta) !== 'stale') return meta;

  const paths = jobPaths(jobId);
  let parsed = { finalText: '', reason: null, errorMessage: null, failure: null, usage: null, sessionId: null, events: [] };
  try {
    parsed = parseEvents(fs.readFileSync(paths.stdout, 'utf8'));
  } catch {
    /* nothing to fold in */
  }
  const stderrText = readTailText(paths.stderr, 65_536);
  const completed = parsed.reason && parsed.reason.kind === 'completed';
  const network = classifyNetworkFailure({ meta: { ...meta, status: 'failed' }, parsed, stderrText });

  // If only the runner died, its DSH child may still be writing. Leaving it
  // alive would let it race a resumed copy on the same files, so it is killed
  // after the durable log has been read (a completed turn is kept instead).
  let orphanKilled = false;
  if (!(parsed.finalText && completed) && Number(meta.dsh_pid) > 0 && isPidAlive(meta.dsh_pid)) {
    try {
      spawnSync('taskkill', ['/PID', String(meta.dsh_pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
      orphanKilled = true;
    } catch {
      /* the child may have exited between the check and the kill */
    }
  }

  let status;
  if (parsed.finalText && completed) status = 'done';
  else if (network) status = 'waiting_network';
  else status = 'interrupted';

  const interrupt = status === 'interrupted'
    ? detectInterruptCause({ sinceIso: meta.started_at || meta.created_at })
    : null;
  const ended = nowIso();
  const progressPath = copyProgressToJob(meta.task_cwd, paths.dir);

  if (parsed.finalText) {
    writeResultPlaceholder(paths, parsed.finalText);
  } else if (status === 'waiting_network') {
    writeResultPlaceholder(
      paths,
      'Paused by a network or API interruption. The job is preserved and will be resumed automatically ' +
        `when the connection returns within two hours. Log: ${paths.stdout}`,
    );
  } else if (status === 'interrupted') {
    writeResultPlaceholder(
      paths,
      `The job stopped before finishing (${INTERRUPT_LABELS[interrupt.cause] || 'unknown cause'}). ` +
        'Progress is preserved in progress.md when present, and the job will resume automatically. ' +
        `Log: ${paths.stdout}`,
    );
  }

  const patch = {
    status,
    ended_at: meta.ended_at || ended,
    duration_seconds: Math.round(minutesBetween(meta.started_at || meta.created_at, meta.ended_at || ended) * 60),
    exit_code: null,
    reason: parsed.reason || null,
    session_id: parsed.sessionId || meta.session_id || null,
    tokens: parsed.usage || null,
    finalized_by: 'server-reconcile',
    note:
      status === 'done'
        ? 'owner process disappeared; completed turn recovered from stdout.log'
        : status === 'waiting_network'
          ? 'owner process disappeared; network/API failure recovered from stdout.log'
          : 'owner process disappeared; status derived from stdout.log and Windows events',
    attempt: Number(meta.attempt) > 0 ? Number(meta.attempt) : 1,
    ...(orphanKilled ? { orphan_dsh_killed: true } : {}),
    ...(progressPath ? { progress_path: progressPath } : {}),
    ...(status === 'waiting_network'
      ? {
          network_failure: network,
          network_failed_at: ended,
          resume_deadline: new Date(Date.now() + NETWORK_RESUME_WINDOW_MINUTES * 60_000).toISOString(),
        }
      : {}),
    ...(status === 'interrupted'
      ? {
          interrupt_cause: interrupt.cause,
          interrupt_evidence: interrupt.evidence,
          interrupt_event_time: interrupt.event_time,
          paused: interrupt.cause === 'lid_hibernate' || interrupt.cause === 'sleep',
        }
      : {}),
  };
  const next = { ...meta, ...patch };
  writeJsonAtomic(paths.meta, next);

  if (status === 'done') {
    appendLedgerSafe(jobId, next, {
      toolCalls: summarizeProgress(parsed.events || []).tool_calls,
      model: next.model,
      log: ledgerLogFor(paths),
    });
    notify(
      `DeepSeek job finished: ${next.title || jobId}`,
      `${jobId} — ${minutesBetween(next.started_at || next.created_at, ended)} min — done`,
    );
  } else if (status === 'waiting_network') {
    notify(
      `Paused by a network interruption: ${next.title || jobId}`,
      `${jobId} — ${statusLabel(next, status)}. It will resume automatically when the connection returns (up to two hours).`,
    );
  } else {
    notify(
      `${statusLabel(next, status)}: ${next.title || jobId}`,
      `${jobId} — cause: ${INTERRUPT_LABELS[interrupt.cause] || 'unknown'}. It will resume automatically when possible.`,
    );
  }
  return next;
}

/** Finalize an intermediate job as failed (expired window, exhausted attempts). */
export function finalizeAsFailed(jobId, note) {
  const meta = readMeta(jobId);
  if (!meta) return null;
  if (TERMINAL_STATUSES.has(String(meta.status))) return meta;
  const paths = jobPaths(jobId);
  const ended = nowIso();
  const progressPath = copyProgressToJob(meta.task_cwd, paths.dir);
  if (!fs.existsSync(paths.result)) {
    writeResultPlaceholder(paths, `The job ended without a resume: ${note}. Log: ${paths.stdout}`);
  }
  const next = {
    ...meta,
    status: 'failed',
    ended_at: meta.ended_at || ended,
    duration_seconds: Math.round(minutesBetween(meta.started_at || meta.created_at, meta.ended_at || ended) * 60),
    finalized_by: 'wakeel-watchdog',
    note,
    attempt: Number(meta.attempt) > 0 ? Number(meta.attempt) : 1,
    ...(progressPath ? { progress_path: progressPath } : {}),
  };
  appendLedgerSafe(jobId, next, {
    toolCalls: summarizeProgress(parseEvents(readTailText(paths.stdout, 4 * 1024 * 1024)).events).tool_calls,
    model: next.model,
    log: ledgerLogFor(paths),
  });
  writeJsonAtomic(paths.meta, next);
  notify(`DeepSeek job failed: ${next.title || jobId}`, `${jobId} — ${note}`);
  return next;
}

/* --------------------------------------------------------------- eligibility */

function settingsWatchdog(settings = loadSettings()) {
  const watchdog = settings.watchdog || {};
  return {
    limit: Math.min(settingInt(watchdog.resume_limit, RESUME_LIMIT), RESUME_LIMIT),
    windowMinutes: settingInt(watchdog.network_resume_window_minutes, NETWORK_RESUME_WINDOW_MINUTES),
    maxConcurrent: Math.min(settingInt(watchdog.max_concurrent, MAX_CONCURRENT), MAX_CONCURRENT),
  };
}

/** Whether a lid/sleep pause must not consume an execution attempt. */
export function isPauseCause(meta) {
  return meta?.interrupt_cause === 'lid_hibernate' || meta?.interrupt_cause === 'sleep';
}

/**
 * @returns {{eligible: boolean, next_attempt: number, pause: boolean, reason: string}}
 */
export function resumeEligibility(meta, { now = Date.now(), settings = loadSettings() } = {}) {
  const config = settingsWatchdog(settings);
  if (!meta) return { eligible: false, next_attempt: 0, pause: false, reason: 'no meta' };
  if (meta.resumed_to) return { eligible: false, next_attempt: 0, pause: false, reason: `already resumed as ${meta.resumed_to}` };
  if (meta.status !== 'waiting_network' && meta.status !== 'interrupted') {
    return { eligible: false, next_attempt: 0, pause: false, reason: `status ${meta.status}` };
  }
  if (meta.status === 'waiting_network') {
    const failedAt = Date.parse(meta.network_failed_at || meta.ended_at || meta.created_at);
    if (Number.isFinite(failedAt) && now - failedAt > config.windowMinutes * 60_000) {
      return { eligible: false, next_attempt: 0, pause: false, reason: 'network resume window expired' };
    }
  }
  const attempt = Number(meta.attempt) > 0 ? Number(meta.attempt) : 1;
  const pause = isPauseCause(meta);
  const nextAttempt = pause ? attempt : attempt + 1;
  if (!pause && nextAttempt > config.limit) {
    return { eligible: false, next_attempt: nextAttempt, pause, reason: 'resume attempts exhausted' };
  }
  return { eligible: true, next_attempt: nextAttempt, pause, reason: 'eligible' };
}

/** Jobs with a live runner right now (fresh runners count as running). */
export function liveRunningJobs() {
  return listJobs().filter((job) => effectiveStatus(job.meta) === 'running');
}

/* ---------------------------------------------------------------- network */

/**
 * Probe the DeepSeek API host with a keyless HTTPS request. Any HTTP answer
 * (even 401/404) proves the network is up; DNS/TCP/TLS failures mean offline.
 */
export function checkOnline({ timeoutMs = 5000 } = {}) {
  const probe = String(process.env.WAKEEL_NET_PROBE || '').toLowerCase();
  if (probe === 'online' || probe === 'offline') {
    return Promise.resolve({ online: probe === 'online', source: 'stub' });
  }
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    let request;
    try {
      request = https.request(
        'https://api.deepseek.com/',
        {
          method: 'GET',
          timeout: timeoutMs,
          headers: { 'user-agent': 'dsh-worker-wakeel/1.5 (keyless connectivity check)' },
        },
        (response) => {
          response.resume();
          finish({ online: true, source: 'https', status: response.statusCode });
        },
      );
    } catch (error) {
      return finish({ online: false, source: 'https', error: error.code || error.message });
    }
    request.on('timeout', () => {
      request.destroy();
      finish({ online: false, source: 'https', error: 'timeout' });
    });
    request.on('error', (error) => finish({ online: false, source: 'https', error: error.code || error.message }));
    request.end();
  });
}

/* ------------------------------------------------------- resume text / job */

/** Concise digest of the last `limit` NDJSON events, for the resume prompt. */
export function buildEventsDigest(events, limit = 40) {
  const list = Array.isArray(events) ? events : [];
  const start = Math.max(0, list.length - limit);
  const lines = [];
  for (let index = start; index < list.length; index += 1) {
    const event = list[index] || {};
    const seq = index + 1;
    const clip = (value, max = 220) => String(value ?? '').replace(/\s+/g, ' ').slice(0, max);
    if (event.type === 'status') {
      lines.push(`#${seq} status ${event.phase || ''} turn=${event.turn ?? ''} step=${event.step ?? ''}`);
    } else if (event.type === 'tool_call') {
      lines.push(`#${seq} tool_call ${event.tool || ''} ${clip(JSON.stringify(event.input ?? {}))}`);
    } else if (event.type === 'tool_result') {
      lines.push(`#${seq} tool_result ${event.status || ''} ${clip(event.result)}`);
    } else if (event.type === 'text') {
      lines.push(`#${seq} text ${clip(event.text)}`);
    } else if (event.type === 'thinking') {
      lines.push(`#${seq} thinking ${clip(event.text, 120)}`);
    } else if (event.type === 'error') {
      lines.push(`#${seq} error ${clip(event.message)}`);
    } else if (event.type === 'final') {
      lines.push(`#${seq} final reason=${clip(JSON.stringify(event.reason ?? null), 120)}`);
    } else {
      lines.push(`#${seq} ${event.type || 'event'}`);
    }
  }
  return lines.join('\n');
}

/** Remove the fixed protocol and the handoff suffix from a stored task text. */
export function stripWorkerSections(text) {
  let out = String(text || '');
  out = out.replace(/\n*## Save Protocol[\s\S]*?(?=\n## Handoff Summary|$)/, '');
  out = out.replace(/\n*## Handoff Summary[\s\S]*$/, '');
  return out.trim();
}

/**
 * Recover the original user task from a job folder. New jobs have
 * `user-task.txt`; pre-1.5 jobs are derived from task.txt (role block and the
 * worker-only sections removed) so they can still be resumed.
 */
export function originalUserTask(meta, jobDir) {
  const paths = jobPaths(path.basename(jobDir));
  try {
    const stored = fs.readFileSync(paths.userTask, 'utf8');
    if (stored.trim()) return stored.trim();
  } catch {
    /* pre-1.5 job */
  }
  let text = '';
  try {
    text = fs.readFileSync(paths.task, 'utf8');
  } catch {
    return '';
  }
  if (meta?.role) {
    const marker = '## Brief';
    const index = text.indexOf(marker);
    if (index >= 0) text = text.slice(index + marker.length);
  }
  return stripWorkerSections(text);
}

/** Build the body handed to the resumed DSH run. */
export function buildResumeBody({ meta, userTask, progressText, progressPath, eventsDigest, sessionMode }) {
  const reason = resumeReasonLabel(meta);
  const parts = [
    `## Resume after ${reason}`,
    '',
    'This is a resume task after an interruption. **Do not redo completed work; verify the last stage ' +
      'quickly, then continue.** Files changed earlier are on disk; do not start from scratch and do not ' +
      'rewrite what is already complete.',
    '',
  ];
  if (sessionMode) {
    parts.push(
      'The original DSH session was restored with `--session-id`, so the previous working context is ' +
        'inside the session. Rely on it together with the progress file and the events below.',
      '',
    );
  } else {
    parts.push('## Original brief', '', userTask || '(not saved)', '');
  }
  parts.push('## Saved progress file', '');
  if (progressText && progressText.trim()) {
    parts.push('```markdown', progressText.trim().slice(0, 20_000), '```', '');
    if (progressPath) parts.push(`Source: \`${progressPath}\``, '');
  } else {
    parts.push(
      'No `.wakeel/progress.md` is saved for this job (the role may be read-only, or execution stopped ' +
        'before the first update). Rely on the event digest below and the full run log.',
      '',
    );
  }
  parts.push('## Last 40 log events', '', '```text', eventsDigest || '(no events)', '```', '');
  parts.push(
    'Start with a quick check of the current state on disk, then continue from the next stage. ' +
      'Keep updating `.wakeel/progress.md` after every stage as the save protocol requires.',
    '',
  );
  return parts.join('\n');
}

/** Append a line to `jobs\watchdog.log`; recovery never breaks on a log error. */
export function appendWatchdogLog(message) {
  try {
    fs.mkdirSync(JOBS_ROOT, { recursive: true });
    fs.appendFileSync(path.join(JOBS_ROOT, 'watchdog.log'), `[${nowIso()}] ${message}\n`, 'utf8');
    return true;
  } catch {
    return false;
  }
}

/**
 * Create and spawn one resume job. Shared by `dsh_resume` and the watchdog.
 * @returns {{ok: boolean, error?: string, new_job_id?: string, attempt?: number,
 *            mode?: string, reason?: string}}
 */
export async function resumeJob(jobId, { source = 'mcp', online = null, settings = loadSettings() } = {}) {
  const meta = readMeta(jobId);
  if (!meta) return { ok: false, error: 'not_found', message: `job not found: ${jobId}` };

  const config = settingsWatchdog(settings);
  if (effectiveStatus(meta) === 'running') {
    return { ok: false, error: 'running', message: 'The job is still running; no resume is needed.' };
  }
  if (TERMINAL_STATUSES.has(String(meta.status))) {
    return { ok: false, error: 'terminal', message: `The job is in the terminal state ${meta.status} and cannot be resumed.` };
  }
  if (meta.resumed_to) {
    const successor = readMeta(meta.resumed_to);
    return {
      ok: true,
      already_resumed: true,
      new_job_id: meta.resumed_to,
      attempt: successor?.attempt ?? null,
      message: `The job was already resumed as ${meta.resumed_to}.`,
    };
  }

  const eligibility = resumeEligibility(meta, { settings });
  if (!eligibility.eligible) {
    if (eligibility.reason === 'resume attempts exhausted') {
      finalizeAsFailed(jobId, `resume attempts exhausted (${config.limit})`);
    } else if (eligibility.reason === 'network resume window expired') {
      finalizeAsFailed(jobId, `network resume window expired (${config.windowMinutes} minutes)`);
    }
    return {
      ok: false,
      error: eligibility.reason,
      message:
        eligibility.reason === 'resume attempts exhausted'
          ? 'All resume attempts for this job are exhausted; it is now failed.'
          : eligibility.reason === 'network resume window expired'
            ? `The network resume window expired (${config.windowMinutes} minutes); the job is now failed.`
            : `The job is not eligible for resume: ${eligibility.reason}`,
    };
  }

  if (online === null) online = await checkOnline();
  if (!online || online.online !== true) {
    return {
      ok: false,
      error: 'offline',
      message: 'No connection to api.deepseek.com right now; the job will not resume until it returns.',
      probe: online || null,
    };
  }

  const running = liveRunningJobs();
  if (running.length >= config.maxConcurrent) {
    return {
      ok: false,
      error: 'concurrency',
      message: `The limit is ${config.maxConcurrent} concurrent jobs; there is no room for a resume job now.`,
      running: running.map((job) => job.jobId),
    };
  }

  const taskCwd = String(meta.task_cwd || '').trim();
  if (!taskCwd || !fs.existsSync(taskCwd)) {
    return { ok: false, error: 'cwd_missing', message: `The working directory does not exist: ${taskCwd || '(empty)'}` };
  }
  if (meta.allow_shared_cwd !== true) {
    const cwdKey = normalizeCwd(taskCwd);
    const conflict = running.find((job) => normalizeCwd(job.meta.task_cwd) === cwdKey);
    if (conflict) {
      return {
        ok: false,
        error: 'cwd_locked',
        message: `The working directory is busy with job ${conflict.jobId}; no resume now.`,
        locked_by: conflict.jobId,
      };
    }
  }

  const paths = jobPaths(jobId);
  const userTask =
    originalUserTask(meta, paths.dir) ||
    String(meta.original_task || '').trim() ||
    '(the original brief was not saved in the job folder)';
  const progress = readProgressForJob(meta, paths.dir);
  const events = (() => {
    try {
      return parseEvents(fs.readFileSync(paths.stdout, 'utf8')).events;
    } catch {
      return [];
    }
  })();
  const sessionId =
    typeof meta.session_id === 'string' && /^session-[A-Za-z0-9._-]+$/.test(meta.session_id)
      ? meta.session_id
      : null;
  const sessionMode = Boolean(sessionId);
  const body = buildResumeBody({
    meta,
    userTask,
    progressText: progress.text,
    progressPath: progress.path,
    eventsDigest: buildEventsDigest(events, 40),
    sessionMode,
  });

  const newId = newJobId();
  const newPaths = jobPaths(newId);
  fs.mkdirSync(newPaths.dir, { recursive: true });

  let taskText;
  let roleMeta = null;
  try {
    if (meta.role) {
      const mode = meta.permission_mode || permissionModeForRole(meta.role);
      const overlayPath = writeRoleOverlay({
        jobDir: newPaths.dir,
        mode,
        workspaceRoot: taskCwd,
        role: meta.role,
      });
      const template = readRoleTemplate(meta.role);
      taskText = composeRoleTask({
        role: meta.role,
        userTask: body,
        jobId: newId,
        workDir: taskCwd,
        explicitCwd: true,
        template,
      });
      roleMeta = {
        role: meta.role,
        permission_mode: mode,
        role_overlay_path: overlayPath,
        role_template_path: meta.role_template_path || null,
        trials_root: meta.trials_root || null,
        category_source: meta.category_source || 'role',
      };
    } else {
      taskText = buildTaskText(body);
    }
  } catch (error) {
    try {
      fs.rmSync(newPaths.dir, { recursive: true, force: true });
    } catch {
      /* leave the half-created folder for inspection */
    }
    return { ok: false, error: 'compose_failed', message: `failed to prepare the resume job: ${error.message}` };
  }

  fs.writeFileSync(newPaths.userTask, `${userTask}\n`, 'utf8');
  fs.writeFileSync(newPaths.task, taskText, 'utf8');

  const timeoutMin = Number(meta.timeout_min) > 0 ? Number(meta.timeout_min) : 60;
  const attempt = eligibility.next_attempt;
  const newMeta = {
    job_id: newId,
    title: meta.title || newId,
    category: meta.category || 'other',
    model: meta.model || '',
    status: 'running',
    created_at: nowIso(),
    started_at: null,
    ended_at: null,
    exit_code: null,
    timeout_min: timeoutMin,
    task_cwd: taskCwd,
    profile: meta.profile || 'headless',
    dsh_bin: null,
    runner_pid: null,
    dsh_pid: null,
    task_path: newPaths.task,
    user_task_path: newPaths.userTask,
    stdout_path: newPaths.stdout,
    stderr_path: newPaths.stderr,
    result_path: newPaths.result,
    meta_path: newPaths.meta,
    tokens: null,
    session_id: null,
    user_task_chars: userTask.length,
    worker_depth: Number(meta.worker_depth) > 0 ? Number(meta.worker_depth) : 1,
    parent_job_id: meta.parent_job_id || null,
    allow_shared_cwd: meta.allow_shared_cwd === true,
    resumed_from: jobId,
    root_job_id: meta.root_job_id || jobId,
    attempt,
    resume_reason: resumeReasonLabel(meta),
    resume_source: source,
    resume_mode: sessionMode ? 'session' : 'textual',
    resume_session_id: sessionId,
    pause_resume: eligibility.pause,
    ...(roleMeta || {}),
  };
  writeJsonAtomic(newPaths.meta, newMeta);

  const runner = path.join(HERE, 'job-runner.mjs');
  const runnerLog = path.join(newPaths.dir, 'runner.log');
  const runnerFd = fs.openSync(runnerLog, 'a');
  let child;
  let spawnError = null;
  try {
    child = spawn(process.execPath, [runner, newPaths.dir], {
      detached: true,
      stdio: ['ignore', 'ignore', runnerFd],
      windowsHide: true,
      env: {
        ...process.env,
        DSH_WORKER_DEPTH: String(newMeta.worker_depth),
      },
    });
  } catch (error) {
    spawnError = error;
  } finally {
    try {
      fs.closeSync(runnerFd);
    } catch {
      /* the child owns its duplicate */
    }
  }
  if (spawnError) {
    const next = {
      ...newMeta,
      status: 'failed',
      ended_at: nowIso(),
      error: `failed to spawn resume runner: ${spawnError.message}`,
    };
    writeJsonAtomic(newPaths.meta, next);
    appendLedgerSafe(newId, next, { toolCalls: 0, model: next.model });
    return { ok: false, error: 'spawn_failed', message: `failed to start the resume runner: ${spawnError.message}` };
  }
  child.on('error', (error) => {
    const current = readJson(newPaths.meta, {}) || newMeta;
    const next = {
      ...current,
      status: 'interrupted',
      ended_at: nowIso(),
      interrupt_cause: 'crash',
      interrupt_evidence: `spawn error: ${error.message}`,
      paused: false,
      note: `failed to spawn resume runner: ${error.message}`,
    };
    writeJsonAtomic(newPaths.meta, next);
  });
  child.on('exit', (code, signal) => {
    const current = readJson(newPaths.meta, {}) || newMeta;
    if (current.status === 'running' && !current.started_at && !current.runner_pid) {
      writeJsonAtomic(newPaths.meta, {
        ...current,
        status: 'interrupted',
        ended_at: nowIso(),
        interrupt_cause: 'crash',
        interrupt_evidence: `resume runner exited before start (code=${code ?? 'null'}, signal=${signal ?? 'null'})`,
        paused: false,
        note: 'the resume runner exited before writing its pid',
      });
    }
  });
  child.unref();

  // The source run is complete as a run: it is superseded, not failed and not
  // done. It gets its own ledger row; the successor carries resumed_from.
  const ended = nowIso();
  const sourceNext = {
    ...meta,
    status: 'resumed',
    ended_at: meta.ended_at || ended,
    duration_seconds: Math.round(minutesBetween(meta.started_at || meta.created_at, meta.ended_at || ended) * 60),
    finalized_by: source === 'watchdog' ? 'wakeel-watchdog' : 'dsh-resume',
    resumed_to: newId,
    resume_attempt: attempt,
    note: `resumed as ${newId} after ${resumeReasonLabel(meta)}`,
    ...(progress.path ? { progress_path: progress.path } : {}),
  };
  appendLedgerSafe(jobId, sourceNext, {
    toolCalls: summarizeProgress(events).tool_calls,
    model: sourceNext.model,
    log: ledgerLogFor(paths),
  });
  writeJsonAtomic(paths.meta, sourceNext);

  notify(
    `DeepSeek job resumed: ${sourceNext.title || jobId}`,
    `${jobId} → ${newId} — ${resumeReasonLabel(meta)} — attempt ${attempt} — ${sessionMode ? 'restored session' : 'full text'}`,
  );

  return {
    ok: true,
    new_job_id: newId,
    resumed_from: jobId,
    attempt,
    pause_resume: eligibility.pause,
    mode: sessionMode ? 'session' : 'textual',
    reason: resumeReasonLabel(meta),
    progress_used: Boolean(progress.text),
    events_used: Math.min(40, events.length),
  };
}

/**
 * One watchdog pass: reconcile stale runners, expire intermediate jobs, then
 * resume eligible jobs under the concurrency cap and the advisory cwd lock.
 * Offline means no changes at all, only one log line.
 */
export async function runWatchdogOnce({ settings = loadSettings() } = {}) {
  const config = settingsWatchdog(settings);
  const online = await checkOnline();
  const report = {
    online: online.online === true,
    reconciled: [],
    expired: [],
    resumed: [],
    skipped: [],
    errors: [],
  };

  if (!report.online) {
    appendWatchdogLog(`offline (${online.error || 'no route'}); no job touched`);
    return report;
  }

  const jobs = listJobs();
  for (const job of jobs) {
    try {
      if (job.meta.status === 'running' && effectiveStatus(job.meta) === 'stale') {
        const next = reconcileStaleJob(job.jobId);
        if (next) report.reconciled.push(`${job.jobId}:${next.status}${next.interrupt_cause ? `/${next.interrupt_cause}` : ''}`);
      }
    } catch (error) {
      report.errors.push(`${job.jobId}: reconcile: ${error.message}`);
    }
  }

  // Expire intermediate jobs that can never resume. Re-read because reconcile
  // may have created new intermediate states.
  for (const job of listJobs()) {
    const meta = job.meta;
    if (meta.status !== 'waiting_network' && meta.status !== 'interrupted') continue;
    if (meta.resumed_to) continue;
    const eligibility = resumeEligibility(meta, { settings });
    if (!eligibility.eligible) {
      try {
        const next = finalizeAsFailed(
          job.jobId,
          eligibility.reason === 'resume attempts exhausted'
            ? `resume attempts exhausted (${config.limit})`
            : eligibility.reason === 'network resume window expired'
              ? `network resume window expired (${config.windowMinutes} minutes)`
              : `not eligible for resume: ${eligibility.reason}`,
        );
        if (next) report.expired.push(`${job.jobId}:${eligibility.reason}`);
      } catch (error) {
        report.errors.push(`${job.jobId}: expire: ${error.message}`);
      }
    }
  }

  const candidates = listJobs()
    .filter((job) => job.meta.status === 'waiting_network' || job.meta.status === 'interrupted')
    .filter((job) => !job.meta.resumed_to)
    .filter((job) => resumeEligibility(job.meta, { settings }).eligible)
    .sort((a, b) => String(a.meta.created_at).localeCompare(String(b.meta.created_at)));

  for (const candidate of candidates) {
    const running = liveRunningJobs();
    if (running.length >= config.maxConcurrent) {
      report.skipped.push(`${candidate.jobId}:concurrency`);
      continue;
    }
    const result = await resumeJob(candidate.jobId, { source: 'watchdog', online, settings });
    if (result.ok && result.new_job_id && !result.already_resumed) {
      report.resumed.push(`${candidate.jobId}->${result.new_job_id}:attempt=${result.attempt}:${result.mode}`);
    } else if (result.ok && result.already_resumed) {
      report.skipped.push(`${candidate.jobId}:already_resumed`);
    } else {
      report.skipped.push(`${candidate.jobId}:${result.error || 'not_resumed'}`);
    }
  }

  appendWatchdogLog(
    `online; reconciled=${report.reconciled.join(',') || '-'} expired=${report.expired.join(',') || '-'} ` +
      `resumed=${report.resumed.join(',') || '-'} skipped=${report.skipped.join(',') || '-'} ` +
      `errors=${report.errors.join(';') || '-'}`,
  );
  return report;
}
