#!/usr/bin/env node
/**
 * Wakeel — a local stdio MCP server that lets Claude delegate work to
 * DeepSeek Harness (DSH) instead of driving the DSH web UI with a browser.
 *
 * Every job is `dsh --profile headless` running as a detached background process
 * in its own folder under <WAKEEL_HOME>/jobs/<job_id>/, so Claude pays one
 * small tool call for `dsh_start` and later reads a compact JSON status/result.
 *
 * Tools: dsh_start, dsh_resume, dsh_status, dsh_result, dsh_cancel, dsh_tail,
 * dsh_review.
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { ListToolsRequestSchema, CallToolRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import {
  DEFAULT_CWD,
  JOBS_ROOT,
  MAX_CONCURRENT,
  MAX_WORKER_DEPTH,
  DEFAULT_TIMEOUT_MIN,
  jobPaths,
  readJson,
  writeJsonAtomic,
  listJobs,
  readMeta,
  safeJobId,
  effectiveStatus,
  normalizeCwd,
  workerDepth,
  currentJobId,
  newJobId,
  buildTaskText,
  parseEvents,
  summarizeProgress,
  extractHandoff,
  minutesBetween,
  nowIso,
  resolveDshBin,
  profileName,
  HANDOFF_SHAPE,
} from './job-lib.mjs';
import {
  appendLedgerSafe,
  countToolCalls,
  ensureLedgerResumeColumn,
  recordJobEnd,
  resolveModel,
  syncLedgerFromJobs,
  updateLedgerReview,
  CATEGORIES,
  DEFAULT_CATEGORY,
  REVIEW_VERDICTS,
  TERMINAL_STATUSES,
} from './ledger.mjs';
import { costPayload, estimateRunningCostLocal } from './pricing.mjs';
import {
  ROLE_ENUM,
  TRIALS_ROOT,
  canonicalRole,
  isRoleName,
  readRoleTemplate,
  categoryForRole,
  permissionModeForRole,
  resolveTaskCwd,
  writeRoleOverlay,
  composeRoleTask,
  roleTemplatePath,
} from './roles.mjs';
import {
  reconcileStaleJob,
  resumeJob,
  statusLabel,
  INTERRUPT_LABELS,
} from './wakeel.mjs';

const SERVER_VERSION = '1.5.0';
const HERE = path.dirname(fileURLToPath(import.meta.url));
const JOB_RUNNER = path.join(HERE, 'job-runner.mjs');

/** Log to stderr only: stdout belongs to the MCP protocol. */
function log(...args) {
  process.stderr.write(`[wakeel] ${args.join(' ')}\n`);
}

function ok(payload) {
  return { content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }] };
}

function fail(message, extra = {}) {
  return {
    content: [{ type: 'text', text: JSON.stringify({ ok: false, error: message, ...extra }, null, 2) }],
    isError: true,
  };
}

/** One-line status record, exactly the shape the task asked for. */
function statusRecord(jobId, meta) {
  const status = effectiveStatus(meta);
  const ended = meta.ended_at || null;
  return {
    job_id: jobId,
    title: meta.title || null,
    status: status === 'stale' ? 'failed' : status,
    status_label: statusLabel(meta, status === 'stale' ? 'failed' : status),
    minutes: minutesBetween(meta.started_at || meta.created_at, ended),
    exit_code: typeof meta.exit_code === 'number' ? meta.exit_code : null,
    interrupt_cause: meta.interrupt_cause || null,
    interrupt_label: meta.interrupt_cause ? INTERRUPT_LABELS[meta.interrupt_cause] || meta.interrupt_cause : null,
    paused: meta.paused === true,
    resumed_from: meta.resumed_from || null,
    resumed_to: meta.resumed_to || null,
    attempt: Number(meta.attempt) > 0 ? Number(meta.attempt) : 1,
  };
}

/** Cost payload for a terminal job: {local, usd, currency, peak}; null when unknown. */
function costFor(meta) {
  return costPayload({
    model: meta?.model,
    tokens: meta?.tokens || {},
    startedAt: meta?.started_at || meta?.created_at,
  });
}

/**
 * A job can outlive the MCP server (or die without its runner). When the runner
 * PID is gone and meta.json still says "running", the shared reconciler folds
 * the log into `done`, `waiting_network` or `interrupted` (with a Windows power
 * event cause). Only `done` is terminal, so an interrupted job keeps its
 * chance to resume. The logic lives in wakeel.mjs because the watchdog needs
 * exactly the same behaviour without the MCP server running.
 */
function reconcile(jobId) {
  return reconcileStaleJob(jobId);
}

/** Jobs that are genuinely running right now. */
function runningJobs() {
  return listJobs()
    .map((job) => ({ jobId: job.jobId, meta: reconcile(job.jobId) || job.meta }))
    .filter((job) => effectiveStatus(job.meta) === 'running');
}

/* ---------------------------------------------------------------- progress */

/**
 * Structured progress for one job, derived from its raw stdout.log NDJSON.
 * `last_activity` is the age of the last log write, so it is only meaningful
 * while the job runs; for a finished job it is reported as null.
 */
function progressFor(jobId, meta) {
  const paths = jobPaths(jobId);
  let stat = null;
  let text = '';
  try {
    stat = fs.statSync(paths.stdout);
    text = fs.readFileSync(paths.stdout, 'utf8');
  } catch {
    /* no log yet: a job that has just started */
  }
  const parsed = parseEvents(text);
  const progress = summarizeProgress(parsed.events);
  const running = effectiveStatus(meta) === 'running';
  return {
    ...progress,
    last_activity:
      running && stat && Number.isFinite(stat.mtimeMs)
        ? Math.max(0, Math.round((Date.now() - stat.mtimeMs) / 1000))
        : null,
    ...(running
      ? {
          // Local-currency estimate from the usage blocks already closed in
          // stdout.log. Peakedness is fixed by the job's start instant.
          cost_so_far: estimateRunningCostLocal({
            model: meta?.model,
            usage: parsed.usage,
            tokensSoFar: progress.tokens_so_far,
            startedAt: meta?.started_at || meta?.created_at,
          }),
        }
      : {}),
  };
}

/* ------------------------------------------------------------------ start */

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Wait up to `seconds` for a job to leave the running state. Reads meta.json
 * (the single source of truth) and never mutates the job.
 * @returns {Promise<boolean>} true once the job is no longer running
 */
async function waitForJob(jobId, seconds) {
  const deadline = Date.now() + seconds * 1000;
  while (Date.now() < deadline) {
    const meta = readMeta(jobId);
    if (!meta || effectiveStatus(meta) !== 'running') return true;
    await sleep(Math.min(250, Math.max(20, deadline - Date.now())));
  }
  const meta = readMeta(jobId);
  return !meta || effectiveStatus(meta) !== 'running';
}

/* ------------------------------------------------------------------ result */

/** Ask DSH itself to condense a long result into the seven-point handoff shape. */
function condenseWithDsh(text) {
  return new Promise((resolve) => {
    const dshBin = resolveDshBin();
    if (!fs.existsSync(dshBin)) return resolve(null);
    const prompt = [
      'You are preparing a handoff summary for a manager agent that reads the output of a long task.',
      'Read the text below, then rewrite it in seven sections in this order with these exact headings:',
      ...HANDOFF_SHAPE.map((label) => `**${label}:**`),
      'Use only facts that appear in the text; never invent files or evidence. Start with "## Handoff Summary".',
      'Be concise: fewer than 3,000 characters.',
      '',
      '--- begin text ---',
      text,
      '--- end text ---',
    ].join('\n');
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    let child;
    try {
      child = spawn(process.execPath, [dshBin, '--profile', profileName(), '-'], {
        cwd: DEFAULT_CWD,
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'ignore'],
        env: { ...process.env, DSH_PERMISSION_MODE: 'danger-full-access' },
      });
    } catch {
      return finish(null);
    }
    let out = '';
    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch {
        /* ignore */
      }
      finish(null);
    }, 240_000);
    child.stdout.on('data', (chunk) => {
      out += chunk.toString('utf8');
    });
    child.on('error', () => {
      clearTimeout(timer);
      finish(null);
    });
    child.on('exit', (code) => {
      clearTimeout(timer);
      finish(code === 0 && out.trim() !== '' ? out.trim() : null);
    });
    child.stdin.on('error', () => {});
    child.stdin.end(prompt + '\n', 'utf8');
  });
}

/** Cut a string around the middle so head and tail both survive. */
function headTail(text, budget) {
  const head = Math.floor(budget * 0.65);
  const tail = budget - head;
  return `${text.slice(0, head)}\n\n… [${text.length - budget} characters clipped from the middle] …\n\n${text.slice(-tail)}`;
}

/* -------------------------------------------------------------------- tools */

const TOOLS = [
  {
    name: 'dsh_start',
    description:
      'Start a DeepSeek Harness (DSH) task as a background job and return immediately, ' +
      'or wait up to wait_seconds and return the dsh_result payload when it finishes. ' +
      'The job runs headless, detached, in its own folder, and survives this tool call. ' +
      `At most ${MAX_CONCURRENT} jobs run concurrently per machine. ` +
      'A second job on the same working directory is refused unless allow_shared_cwd=true. ' +
      `Nested starts from inside a job are refused at depth ${MAX_WORKER_DEPTH}. ` +
      'An optional role (researcher | executor | developer | reviewer, or the Arabic aliases) prepends a role template, defaults the cwd to ' +
      `${TRIALS_ROOT}\\<job_id>, auto-selects the matching category, and pins the DSH sandbox mode ` +
      '(read-only for researcher/reviewer, workspace-write for executor/developer). Without a role nothing changes.',
    inputSchema: {
      type: 'object',
      properties: {
        task: { type: 'string', description: 'The full task text handed to DSH (any language is fine).' },
        role: {
          type: 'string',
          enum: ROLE_ENUM,
          description:
            'Optional role. researcher -> research + read-only; executor -> files + workspace-write; ' +
            'developer -> code + workspace-write; reviewer -> review + read-only. ' +
            'Arabic aliases (باحث، منفذ، مطور، مراجع) are accepted too.',
        },
        cwd: {
          type: 'string',
          description: `Working directory for the DSH process. Default: ${DEFAULT_CWD}`,
        },
        title: { type: 'string', description: 'Short human title used in notifications and listings.' },
        category: {
          type: 'string',
          enum: CATEGORIES,
          description: `Optional metrics category (default: ${DEFAULT_CATEGORY}).`,
        },
        timeout_min: {
          type: 'number',
          description: `Kill the job after this many minutes. Default: ${DEFAULT_TIMEOUT_MIN}`,
        },
        allow_shared_cwd: {
          type: 'boolean',
          description:
            'Allow this job to share its cwd with another running job (advisory lock bypass). Default: false.',
        },
        wait_seconds: {
          type: 'number',
          minimum: 0,
          maximum: 120,
          description:
            'Block up to this many seconds (max 120) before returning. Returns the dsh_result payload if the job finishes in time, otherwise the running status.',
        },
      },
      required: ['task'],
      additionalProperties: false,
    },
  },
  {
    name: 'dsh_resume',
    description:
      'Resume a job that stopped on a network/API failure (waiting_network) or because its runner died ' +
      '(interrupted). Creates a new job with the original task, a resume header, the saved progress.md and ' +
      'the last 40 log events; keeps the same role, cwd, category and timeout; continues the persisted DSH ' +
      'session with --session-id when available. Attempts are capped at 3 (a lid/sleep pause is not counted). ' +
      'The watchdog uses exactly the same logic.',
    inputSchema: {
      type: 'object',
      properties: {
        job_id: { type: 'string', description: 'Job id to resume (waiting_network or interrupted).' },
      },
      required: ['job_id'],
      additionalProperties: false,
    },
  },
  {
    name: 'dsh_status',
    description:
      'Report one job, or the 20 most recent jobs, as compact JSON. ' +
      'Also finalizes jobs whose owner process died without writing a result.',
    inputSchema: {
      type: 'object',
      properties: {
        job_id: { type: 'string', description: 'Omit to list the 20 most recent jobs.' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'dsh_result',
    description:
      'Return the final answer of a finished job. When the answer is longer than max_chars it returns a ' +
      'condensed handoff (Result / What was done / Files affected / Evidence / Assumptions / Not done / ' +
      'Decisions needed from the owner) plus the absolute path of the full result.md.',
    inputSchema: {
      type: 'object',
      properties: {
        job_id: { type: 'string', description: 'Job id returned by dsh_start.' },
        max_chars: { type: 'number', description: 'Default: 6000' },
      },
      required: ['job_id'],
      additionalProperties: false,
    },
  },
  {
    name: 'dsh_cancel',
    description: 'Kill a running job, including its whole process tree, and mark it cancelled.',
    inputSchema: {
      type: 'object',
      properties: { job_id: { type: 'string', description: 'Job id to cancel.' } },
      required: ['job_id'],
      additionalProperties: false,
    },
  },
  {
    name: 'dsh_tail',
    description: 'Return the last lines of a job log for progress checks (defaults to stdout events).',
    inputSchema: {
      type: 'object',
      properties: {
        job_id: { type: 'string', description: 'Job id to inspect.' },
        lines: { type: 'number', description: 'Default: 40' },
      },
      required: ['job_id'],
      additionalProperties: false,
    },
  },
  {
    name: 'dsh_review',
    description:
      'Record a human review verdict for a finished job. Updates meta.json and the matching row in the ' +
      'metrics ledger (atomic replace); the job status is never changed.',
    inputSchema: {
      type: 'object',
      properties: {
        job_id: { type: 'string', description: 'Job id to review.' },
        verdict: { type: 'string', enum: REVIEW_VERDICTS, description: 'accepted | rework | rejected' },
        rework_rounds: {
          type: 'number',
          minimum: 0,
          description: 'Optional number of rework rounds; kept unchanged when omitted.',
        },
      },
      required: ['job_id', 'verdict'],
      additionalProperties: false,
    },
  },
];

/* --------------------------------------------------------------- executors */

async function dshStart(args) {
  const task = typeof args?.task === 'string' ? args.task.trim() : '';
  if (!task) return fail('task is required and must be a non-empty string');

  // Optional role. Arabic aliases are canonicalised before anything is stored.
  const roleInput = typeof args?.role === 'string' && args.role.trim() ? args.role.trim() : null;
  if (roleInput && !isRoleName(roleInput)) {
    return fail(`invalid role: ${roleInput}. allowed: ${ROLE_ENUM.join(' | ')}`);
  }
  const role = roleInput ? canonicalRole(roleInput) : null;
  let roleTemplate = null;
  if (role) {
    try {
      roleTemplate = readRoleTemplate(role);
    } catch (error) {
      return fail(`failed to read the "${role}" role template: ${error.message}`);
    }
  }

  const jobId = newJobId();
  // A role without cwd gets <TRIALS_ROOT>/<job_id>; no role keeps the old default.
  const cwdPlan = resolveTaskCwd({ role: role, givenCwd: args.cwd, jobId });

  // Origin-chain guard: a server running inside a job inherits the parent job id
  // and depth. Refuse before doing any work so no folder/meta is created.
  const parentJobId = currentJobId();
  const depth = workerDepth();
  if (parentJobId && depth >= MAX_WORKER_DEPTH) {
    return fail(
      `Origin-chain guard: this request came from inside job ${parentJobId} at depth ${depth}. ` +
        `Starting a new job at depth ${depth} or deeper is not allowed (maximum ${MAX_WORKER_DEPTH}). ` +
        'Finish the work inside the current job or start from the root.',
      { parent_job_id: parentJobId, worker_depth: depth, max_depth: MAX_WORKER_DEPTH },
    );
  }

  const running = runningJobs();
  if (running.length >= MAX_CONCURRENT) {
    return fail(
      `The limit is ${MAX_CONCURRENT} concurrent jobs, and ${running.length} are running: ` +
        running.map((job) => job.jobId).join(', ') +
        '. Wait for one to finish or cancel one with dsh_cancel.',
      { running: running.map((job) => job.jobId) },
    );
  }

  const taskCwd = cwdPlan.cwd;
  if (cwdPlan.trialDir) {
    try {
      fs.mkdirSync(cwdPlan.trialDir, { recursive: true });
    } catch (error) {
      return fail(`failed to create the trial folder ${cwdPlan.trialDir}: ${error.message}`);
    }
  } else if (!fs.existsSync(taskCwd)) {
    return fail(`cwd does not exist: ${taskCwd}`);
  }

  // Advisory cwd lock, derived from live jobs only (no lock files): a job whose
  // runner PID is gone is reconciled and therefore does not hold a lock.
  const allowSharedCwd = args?.allow_shared_cwd === true;
  if (!allowSharedCwd) {
    const cwdKey = normalizeCwd(taskCwd);
    const conflict = running.find((job) => normalizeCwd(job.meta.task_cwd) === cwdKey);
    if (conflict) {
      const conflictTitle = conflict.meta.title ? ` («${conflict.meta.title}»)` : '';
      return fail(
        `The working directory "${taskCwd}" is busy with job ${conflict.jobId}${conflictTitle}, which is still running. ` +
          'Wait for it to finish, use another cwd, or pass allow_shared_cwd=true to allow concurrent writes.',
        { cwd: taskCwd, locked_by: conflict.jobId, locked_by_title: conflict.meta.title || null },
      );
    }
  }

  const timeoutMin = Number(args.timeout_min) > 0 ? Number(args.timeout_min) : DEFAULT_TIMEOUT_MIN;
  if (timeoutMin > 24 * 60) return fail('timeout_min must be at most 1440');

  const explicitCategory =
    typeof args?.category === 'string' && args.category.trim() ? args.category.trim() : null;
  // A role supplies the category when the caller did not: researcher->research,
  // executor->files, developer->code, reviewer->review. No role keeps the default.
  const requestedCategory =
    explicitCategory || (role ? categoryForRole(role) : DEFAULT_CATEGORY);
  if (!CATEGORIES.includes(requestedCategory)) {
    return fail(`invalid category: ${requestedCategory}. allowed: ${CATEGORIES.join(' | ')}`);
  }

  const requestedWait = Number(args?.wait_seconds);
  const waitSeconds = Number.isFinite(requestedWait) && requestedWait > 0 ? Math.min(120, Math.floor(requestedWait)) : 0;

  const paths = jobPaths(jobId);
  fs.mkdirSync(paths.dir, { recursive: true });

  const title = typeof args.title === 'string' && args.title.trim() ? args.title.trim() : task.slice(0, 80);
  let taskText = buildTaskText(task);
  let roleMeta = null;
  if (role) {
    const mode = permissionModeForRole(role);
    let overlayPath;
    try {
      overlayPath = writeRoleOverlay({
        jobDir: paths.dir,
        mode,
        workspaceRoot: taskCwd,
        role: role,
      });
      taskText = composeRoleTask({
        role: role,
        userTask: task,
        jobId,
        workDir: taskCwd,
        explicitCwd: cwdPlan.explicit,
        template: roleTemplate,
      });
    } catch (error) {
      return fail(`failed to prepare the "${role}" role: ${error.message}`, { job_dir: paths.dir });
    }
    roleMeta = {
      role: role,
      permission_mode: mode,
      role_overlay_path: overlayPath,
      role_template_path: roleTemplatePath(role),
      trials_root: TRIALS_ROOT,
      category_source: explicitCategory ? 'explicit' : 'role',
    };
  }
  fs.writeFileSync(paths.task, taskText, 'utf8');
  // The raw task is what a resume re-sends in textual mode and what the reader
  // uses to rebuild the original brief; task.txt holds the full role/protocol
  // envelope. It is not a secret and lives only in the job folder.
  fs.writeFileSync(paths.userTask, `${task}\n`, 'utf8');

  const meta = {
    job_id: jobId,
    title,
    category: requestedCategory,
    model: resolveModel(),
    status: 'running',
    created_at: nowIso(),
    started_at: null,
    ended_at: null,
    exit_code: null,
    timeout_min: timeoutMin,
    task_cwd: taskCwd,
    profile: profileName(),
    dsh_bin: resolveDshBin(),
    runner_pid: null,
    dsh_pid: null,
    task_path: paths.task,
    user_task_path: paths.userTask,
    stdout_path: paths.stdout,
    stderr_path: paths.stderr,
    result_path: paths.result,
    meta_path: paths.meta,
    tokens: null,
    session_id: null,
    user_task_chars: task.length,
    worker_depth: depth + 1,
    parent_job_id: parentJobId,
    allow_shared_cwd: allowSharedCwd,
    attempt: 1,
    root_job_id: jobId,
    resumed_from: null,
    ...(roleMeta || {}),
  };
  writeJsonAtomic(paths.meta, meta);

  // The runner's own stderr (module/startup errors) must be visible somewhere:
  // DSH diagnostics go to stderr.log, so keep a separate runner.log.
  const runnerLog = path.join(paths.dir, 'runner.log');
  const runnerFd = fs.openSync(runnerLog, 'a');
  let child;
  let spawnError = null;
  try {
    child = spawn(process.execPath, [JOB_RUNNER, paths.dir], {
      detached: true,
      stdio: ['ignore', 'ignore', runnerFd],
      windowsHide: true,
      env: { ...process.env, DSH_WORKER_DEPTH: String(depth + 1) },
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
      ...meta,
      status: 'interrupted',
      ended_at: nowIso(),
      interrupt_cause: 'crash',
      interrupt_evidence: `spawn error: ${spawnError.message}`,
      paused: false,
      note: `failed to spawn job runner: ${spawnError.message}`,
    };
    writeJsonAtomic(paths.meta, next);
    return fail(`failed to start the job runner: ${spawnError.message}`, { job_id: jobId, job_dir: paths.dir });
  }
  child.on('error', (error) => {
    log(`failed to spawn job runner: ${error.message}`);
    const current = readJson(paths.meta, {}) || meta;
    const next = {
      ...current,
      status: 'interrupted',
      ended_at: nowIso(),
      interrupt_cause: 'crash',
      interrupt_evidence: `spawn error: ${error.message}`,
      paused: false,
      note: `failed to spawn job runner: ${error.message}`,
    };
    writeJsonAtomic(paths.meta, next);
  });
  child.on('exit', (code, signal) => {
    // A runner that exits before writing runner_pid never owned the job. Keep it
    // resumable instead of leaving a phantom `running` record for 60 seconds.
    const current = readJson(paths.meta, {}) || meta;
    if (current.status === 'running' && !current.started_at && !current.runner_pid) {
      const next = {
        ...current,
        status: 'interrupted',
        ended_at: nowIso(),
        interrupt_cause: 'crash',
        interrupt_evidence: `runner exited before start (code=${code ?? 'null'}, signal=${signal ?? 'null'})`,
        paused: false,
        note: 'the job runner exited before writing its pid',
        attempt: Number(current.attempt) > 0 ? Number(current.attempt) : 1,
      };
      writeJsonAtomic(paths.meta, next);
      log(`runner for ${jobId} exited before start; marked interrupted`);
    }
  });
  child.unref();

  const base = {
    job_id: jobId,
    status: 'running',
    title,
    cwd: taskCwd,
    timeout_min: timeoutMin,
    job_dir: paths.dir,
    ...(role
      ? {
          role: role,
          category: requestedCategory,
          category_source: explicitCategory ? 'explicit' : 'role',
          permission_mode: roleMeta.permission_mode,
          trial_dir: cwdPlan.trialDir,
          role_overlay_path: roleMeta.role_overlay_path,
        }
      : {}),
  };
  log(
    `started ${jobId} (timeout ${timeoutMin} min, cwd ${taskCwd}, depth ${depth + 1}, wait ${waitSeconds}s)`,
  );

  if (waitSeconds > 0) {
    const waitBegan = Date.now();
    if (await waitForJob(jobId, waitSeconds)) {
      log(`${jobId} finished within ${waitSeconds}s; returning the dsh_result payload`);
      return await dshResult({ job_id: jobId });
    }
    return ok({
      ...base,
      waited_seconds: Math.round((Date.now() - waitBegan) / 100) / 10,
      note: 'The job did not finish within wait_seconds; it is still running. Follow it with dsh_status or dsh_result.',
    });
  }
  return ok(base);
}

/**
 * Resume one interrupted/network-paused job. The heavy lifting is shared with
 * wakeel-watchdog.mjs (`resumeJob`), so manual and automatic resumes are
 * identical by construction.
 */
async function dshResume(args) {
  const jobId = safeJobId(args?.job_id);
  if (!jobId) return fail(`invalid job_id: ${String(args?.job_id)}`);
  const meta = reconcile(jobId);
  if (!meta) return fail(`job not found: ${jobId}`, { jobs_root: JOBS_ROOT });
  const status = effectiveStatus(meta);
  if (status === 'running') {
    return ok({
      job_id: jobId,
      status: 'running',
      message: 'The job is still running; no resume is needed.',
    });
  }
  if (TERMINAL_STATUSES.has(String(meta.status)) && meta.status !== 'resumed') {
    return fail(
      `The job is in the terminal state ${meta.status} and cannot be resumed. ` +
        'Use dsh_start for a new job.',
      { status: meta.status, resumed_from: meta.resumed_from || null },
    );
  }
  const result = await resumeJob(jobId, { source: 'mcp' });
  if (!result.ok) {
    return fail(result.message || `failed to resume ${jobId}`, {
      job_id: jobId,
      reason: result.error || null,
      probe: result.probe || null,
      running: result.running || null,
    });
  }
  if (result.already_resumed) {
    return ok({
      job_id: jobId,
      status: 'resumed',
      already_resumed: true,
      new_job_id: result.new_job_id,
      attempt: result.attempt,
      message: result.message || `The job was already resumed as ${result.new_job_id}.`,
    });
  }
  log(`resumed ${jobId} -> ${result.new_job_id} (attempt ${result.attempt}, ${result.mode})`);
  return ok({
    job_id: jobId,
    status: 'resumed',
    new_job_id: result.new_job_id,
    resumed_from: jobId,
    attempt: result.attempt,
    pause_resume: result.pause_resume,
    mode: result.mode,
    reason: result.reason,
    progress_used: result.progress_used,
    events_used: result.events_used,
    message:
      `Created resume job ${result.new_job_id} as attempt ${result.attempt}. ` +
      'Follow it with dsh_status or dsh_result.',
  });
}

function dshStatus(args) {
  const requested = args?.job_id;
  if (typeof requested === 'string' && requested.trim()) {
    const jobId = safeJobId(requested);
    if (!jobId) return fail(`invalid job_id: ${String(requested)}`);
    const meta = reconcile(jobId);
    if (!meta) return fail(`job not found: ${jobId}`, { jobs_root: JOBS_ROOT });
    const record = { ...statusRecord(jobId, meta), ...progressFor(jobId, meta) };
    return ok({
      ...record,
      // Single finished job: the full cost. Running jobs carry cost_so_far
      // inside the progress fields instead.
      ...(record.status === 'running' ? {} : { cost: costFor(meta) }),
      reason: meta.reason || null,
      tokens: meta.tokens || null,
      result_path: meta.result_path || null,
      progress_path: meta.progress_path || null,
      network_failure: meta.network_failure || null,
      resume_deadline: meta.resume_deadline || null,
      interrupt_evidence: meta.interrupt_evidence || null,
      note: meta.note || null,
      resumable:
        meta.status === 'waiting_network' ||
        (meta.status === 'interrupted' && !meta.resumed_to),
      job_dir: jobPaths(jobId).dir,
    });
  }
  const jobs = listJobs()
    .slice(0, 20)
    .map((job) => {
      const meta = reconcile(job.jobId) || job.meta;
      const record = statusRecord(job.jobId, meta);
      // Only live jobs need progress; finished ones keep the list compact.
      return effectiveStatus(meta) === 'running' ? { ...record, ...progressFor(job.jobId, meta) } : record;
    });
  return ok({ jobs_root: JOBS_ROOT, count: jobs.length, jobs });
}

async function dshResult(args) {
  const jobId = safeJobId(args?.job_id);
  if (!jobId) return fail(`invalid job_id: ${String(args?.job_id)}`);
  const meta = reconcile(jobId);
  if (!meta) return fail(`job not found: ${jobId}`, { jobs_root: JOBS_ROOT });

  const maxChars = Number(args?.max_chars) > 0 ? Math.floor(Number(args.max_chars)) : 6000;
  const paths = jobPaths(jobId);
  const status = effectiveStatus(meta);
  if (status === 'running') {
    return ok({
      job_id: jobId,
      status: 'running',
      minutes: minutesBetween(meta.started_at || meta.created_at, null),
      message: 'The job is still running. Use dsh_status or dsh_tail to follow it.',
      cost_so_far: progressFor(jobId, meta).cost_so_far ?? null,
      result_path: null,
    });
  }

  let full = '';
  try {
    full = fs.readFileSync(paths.result, 'utf8');
  } catch {
    /* fall back to the raw event stream below */
  }
  if (!full.trim()) {
    const parsed = parseEvents(fs.existsSync(paths.stdout) ? fs.readFileSync(paths.stdout, 'utf8') : '');
    full = parsed.finalText || parsed.errorMessage || '';
  }
  if (!full.trim()) {
    const cancelled = status === 'cancelled' || status === 'timeout';
    return ok({
      job_id: jobId,
      status: status === 'stale' ? 'failed' : status,
      status_label: statusLabel(meta, status),
      exit_code: meta.exit_code ?? null,
      result: null,
      cost: costFor(meta),
      resumable: status === 'waiting_network' || status === 'interrupted',
      attempt: Number(meta.attempt) > 0 ? Number(meta.attempt) : 1,
      resumed_from: meta.resumed_from || null,
      resumed_to: meta.resumed_to || null,
      message: cancelled
        ? `The job was stopped (${status}) before producing a final text answer. Log: ${paths.stdout}`
        : `No final text answer. See ${paths.stderr} and ${paths.stdout}.`,
      result_path: paths.result,
    });
  }

  const base = {
    job_id: jobId,
    title: meta.title || null,
    status: status === 'stale' ? 'failed' : status,
    status_label: statusLabel(meta, status),
    minutes: minutesBetween(meta.started_at || meta.created_at, meta.ended_at),
    exit_code: typeof meta.exit_code === 'number' ? meta.exit_code : null,
    result_path: paths.result,
    full_chars: full.length,
    tokens: meta.tokens || null,
    session_id: meta.session_id || null,
    cost: costFor(meta),
    attempt: Number(meta.attempt) > 0 ? Number(meta.attempt) : 1,
    resumed_from: meta.resumed_from || null,
    resumed_to: meta.resumed_to || null,
    resumable: status === 'waiting_network' || status === 'interrupted',
    ...(meta.interrupt_cause ? { interrupt_cause: meta.interrupt_cause } : {}),
  };

  if (full.length <= maxChars) {
    return ok({ ...base, condensed: false, returned_chars: full.length, result: full });
  }

  const handoff = extractHandoff(full);
  const cap = Math.max(maxChars * 2, 8000);
  if (handoff) {
    const text = handoff.length <= cap ? handoff : headTail(handoff, cap);
    return ok({
      ...base,
      condensed: true,
      condensed_by: 'existing-handoff-section',
      returned_chars: text.length,
      handoff_shape: HANDOFF_SHAPE,
      result: text,
    });
  }

  const condensed = await condenseWithDsh(full);
  if (condensed) {
    return ok({
      ...base,
      condensed: true,
      condensed_by: 'second-dsh-call',
      returned_chars: condensed.length,
      handoff_shape: HANDOFF_SHAPE,
      result: condensed,
    });
  }

  const text = headTail(full, maxChars);
  return ok({
    ...base,
    condensed: true,
    condensed_by: 'head-tail-truncation',
    note: 'A second DSH call could not condense the text, so the head and tail were returned. Read the full file for details.',
    returned_chars: text.length,
    result: text,
  });
}

async function dshCancel(args) {
  const jobId = safeJobId(args?.job_id);
  if (!jobId) return fail(`invalid job_id: ${String(args?.job_id)}`);
  const meta = reconcile(jobId);
  if (!meta) return fail(`job not found: ${jobId}`, { jobs_root: JOBS_ROOT });
  const currentStatus = effectiveStatus(meta);
  if (currentStatus !== 'running') {
    // A paused/interrupted job has not ended: cancelling it must stop a future
    // automatic resume, so it becomes a real terminal `cancelled` record.
    if (meta.status === 'waiting_network' || meta.status === 'interrupted') {
      const paths = jobPaths(jobId);
      const ended = nowIso();
      const next = {
        ...meta,
        status: 'cancelled',
        ended_at: ended,
        duration_seconds: Math.round(minutesBetween(meta.started_at || meta.created_at, ended) * 60),
        finalized_by: 'server-cancel',
        note: 'cancelled while waiting to resume',
      };
      appendLedgerSafe(jobId, next, { toolCalls: countToolCalls(jobId), model: next.model });
      writeJsonAtomic(paths.meta, next);
      log(`cancelled intermediate ${jobId}`);
      return ok({ job_id: jobId, status: 'cancelled', message: 'The job was cancelled before it could resume.' });
    }
    return ok({ job_id: jobId, status: currentStatus, message: 'The job is not running; nothing to cancel.' });
  }

  const paths = jobPaths(jobId);
  try {
    fs.writeFileSync(paths.cancelFlag, nowIso(), 'utf8');
  } catch {
    /* ignore */
  }

  const killPid = (pid) =>
    new Promise((resolve) => {
      const child = spawn('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
      child.on('error', resolve);
      child.on('exit', resolve);
    });

  // A cancel can arrive before the runner has written runner_pid. Kill whatever
  // is known, then re-read for up to 2 s so a late-starting runner is caught;
  // the runner also self-cancels when it sees cancel.requested.
  const deadline = Date.now() + 2000;
  let current = meta;
  while (effectiveStatus(current) === 'running') {
    const targets = [...new Set([current.runner_pid, current.dsh_pid])].filter((pid) => Number(pid) > 0);
    for (const pid of targets) await killPid(pid);
    if (Date.now() >= deadline) break;
    await sleep(150);
    current = readMeta(jobId) || current;
  }

  // The job may have finished on its own while we were killing it. Never
  // rewrite a genuine final status as cancelled.
  if (current.status === 'done' || current.status === 'failed' || current.status === 'timeout') {
    appendLedgerSafe(jobId, current, { toolCalls: countToolCalls(jobId), model: current.model });
    return ok({
      job_id: jobId,
      status: current.status,
      message: 'The job finished before the cancel completed; its terminal status was left unchanged.',
    });
  }

  const ended = nowIso();
  const next = {
    ...current,
    status: 'cancelled',
    ended_at: ended,
    duration_seconds: Math.round(minutesBetween(current.started_at || current.created_at, ended) * 60),
    finalized_by: 'server-cancel',
    note: 'cancelled on request',
  };
  // Ledger first, then the terminal status: a reader that sees "cancelled" is
  // guaranteed to find its row. A ledger failure still never changes the status.
  const toolCalls = countToolCalls(jobId);
  appendLedgerSafe(jobId, next, { toolCalls, model: next.model });
  writeJsonAtomic(paths.meta, next);
  log(`cancelled ${jobId}`);
  return ok({ job_id: jobId, status: 'cancelled', minutes: minutesBetween(next.started_at, ended) });
}

/** Record a review verdict in meta.json and the matching ledger row. */
async function dshReview(args) {
  const jobId = safeJobId(args?.job_id);
  if (!jobId) return fail(`invalid job_id: ${String(args?.job_id)}`);

  const verdict = typeof args?.verdict === 'string' ? args.verdict.trim() : '';
  if (!REVIEW_VERDICTS.includes(verdict)) {
    return fail(`invalid verdict: ${String(args?.verdict)}. allowed: ${REVIEW_VERDICTS.join(' | ')}`);
  }

  let rounds;
  if (args?.rework_rounds !== undefined && args?.rework_rounds !== null) {
    const numeric = Number(args.rework_rounds);
    if (!Number.isInteger(numeric) || numeric < 0) {
      return fail('rework_rounds must be a non-negative integer');
    }
    rounds = numeric;
  }

  const meta = reconcile(jobId);
  if (!meta) return fail(`job not found: ${jobId}`, { jobs_root: JOBS_ROOT });

  const paths = jobPaths(jobId);
  const next = {
    ...meta,
    review: verdict,
    rework_rounds:
      rounds !== undefined
        ? rounds
        : Number.isInteger(Number(meta.rework_rounds)) && Number(meta.rework_rounds) >= 0
          ? Number(meta.rework_rounds)
          : 0,
    reviewed_at: nowIso(),
  };
  writeJsonAtomic(paths.meta, next);

  const terminal = TERMINAL_STATUSES.has(String(next.status));
  let ledgerUpdated = false;
  let note = null;
  if (terminal) {
    try {
      const updated = updateLedgerReview(jobId, verdict, next.rework_rounds);
      ledgerUpdated = updated.found;
      if (!updated.found) {
        const appended = recordJobEnd(jobId, next, { model: next.model });
        ledgerUpdated = appended.ok === true && appended.added === true;
        if (appended.duplicate) {
          // A runner wrote the row between our update and append; retry the
          // review update so the row carries the verdict we just persisted.
          const retried = updateLedgerReview(jobId, verdict, next.rework_rounds);
          ledgerUpdated = retried.found;
        }
        if (appended.skipped) note = `ledger row was not added: ${appended.skipped}`;
      }
    } catch (error) {
      note = `failed to update the ledger: ${error && error.message ? error.message : String(error)}`;
      log(`dsh_review ledger update failed for ${jobId}: ${note}`);
    }
  } else {
    note = 'The job has not finished yet; the review will be applied to its ledger row when it ends.';
  }

  return ok({
    job_id: jobId,
    status: effectiveStatus(next) === 'stale' ? 'failed' : effectiveStatus(next),
    review: verdict,
    rework_rounds: next.rework_rounds,
    ledger_updated: ledgerUpdated,
    ...(note ? { note } : {}),
  });
}

function dshTail(args) {
  const jobId = safeJobId(args?.job_id);
  if (!jobId) return fail(`invalid job_id: ${String(args?.job_id)}`);
  const meta = reconcile(jobId);
  if (!meta) return fail(`job not found: ${jobId}`, { jobs_root: JOBS_ROOT });
  const lines = Math.min(Math.max(Math.floor(Number(args?.lines) || 40), 1), 400);
  const paths = jobPaths(jobId);

  const readTail = (file) => {
    try {
      return fs.readFileSync(file, 'utf8').trimEnd().split(/\r?\n/);
    } catch {
      return [];
    }
  };
  const truncate = (line) => (line.length > 600 ? `${line.slice(0, 600)}…` : line);

  let source = 'stdout.log';
  let tail = readTail(paths.stdout);
  if (tail.length === 0) {
    source = 'stderr.log';
    tail = readTail(paths.stderr);
  }
  return ok({
    job_id: jobId,
    status: effectiveStatus(meta) === 'stale' ? 'failed' : effectiveStatus(meta),
    source,
    lines: Math.min(lines, tail.length),
    tail: tail.slice(-lines).map(truncate),
  });
}

/* ------------------------------------------------------------------- wiring */

/**
 * Build the MCP server object without choosing a transport. The stdio entry
 * point below calls this, and tests connect it to an in-memory transport in the
 * same process.
 * @returns {Server}
 */
export function createWakeelServer() {
  const server = new Server(
    { name: 'wakeel', version: SERVER_VERSION },
    {
      capabilities: { tools: {} },
      instructions:
        'Delegate long tasks to DeepSeek Harness via Wakeel: dsh_start returns a job id immediately (or blocks up to ' +
        'wait_seconds and returns dsh_result), then poll dsh_status for step/tool progress, read dsh_result, ' +
        'or dsh_tail for raw logs. A second job on the same cwd is refused unless allow_shared_cwd=true. ' +
        'An optional role (researcher | executor | developer | reviewer, or the Arabic aliases) prepends a role ' +
        `template, defaults the cwd to ${TRIALS_ROOT}\\<job_id>, auto-selects the category, and pins the DSH sandbox mode. ` +
        'Every task carries the fixed save protocol, and a network/interrupted job can be continued ' +
        'with dsh_resume (same role/cwd/category/timeout, 3 attempts; the watchdog does this automatically). ' +
        'Jobs live under ' +
        JOBS_ROOT +
        ' and survive this MCP session.',
    },
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: TOOLS }));

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const { name, arguments: args } = request.params ?? {};
    try {
      switch (name) {
        case 'dsh_start':
          return await dshStart(args ?? {});
        case 'dsh_resume':
          return await dshResume(args ?? {});
        case 'dsh_status':
          return dshStatus(args ?? {});
        case 'dsh_result':
          return await dshResult(args ?? {});
        case 'dsh_cancel':
          return await dshCancel(args ?? {});
        case 'dsh_tail':
          return dshTail(args ?? {});
        case 'dsh_review':
          return await dshReview(args ?? {});
        default:
          return fail(`unknown tool: ${String(name)}`);
      }
    } catch (error) {
      log(`tool ${String(name)} failed: ${error && error.stack ? error.stack : String(error)}`);
      return fail(`${error && error.message ? error.message : String(error)}`);
    }
  });

  return server;
}

/** Run one-time startup maintenance, then serve MCP over stdio. */
export async function startStdioServer() {
  fs.mkdirSync(JOBS_ROOT, { recursive: true });

  // One-time safe ledger migrations before any row is written. Each copies the
  // file first and is a no-op on a current layout.
  try {
    const migration = ensureLedgerResumeColumn();
    if (migration && migration.migrated) log(`ledger migrated: ${migration.backup_path || ''}`);
    else if (migration && migration.ok === false) log(`ledger migration skipped: ${migration.error}`);
  } catch (error) {
    log(`ledger migration skipped: ${error && error.message ? error.message : String(error)}`);
  }

  // Self-healing backfill: if a crash landed between meta.json and the ledger,
  // the next server start repairs it. Running jobs stay untouched; test and
  // scratch folders are excluded. A failure here only logs to stderr.
  try {
    const synced = syncLedgerFromJobs();
    if (synced.added > 0) log(`ledger backfill: added ${synced.added} row(s) to ${synced.ledger_path}`);
  } catch (error) {
    log(`ledger backfill skipped: ${error && error.message ? error.message : String(error)}`);
  }

  const server = createWakeelServer();
  const transport = new StdioServerTransport();
  await server.connect(transport);
  log(`wakeel ${SERVER_VERSION} ready — jobs=${JOBS_ROOT} dsh=${resolveDshBin()} profile=${profileName()}`);
}

const invokedDirectly =
  typeof process.argv[1] === 'string' &&
  path.resolve(process.argv[1]).toLowerCase() === fileURLToPath(import.meta.url).toLowerCase();

if (invokedDirectly) {
  fs.mkdirSync(JOBS_ROOT, { recursive: true });
  await startStdioServer();
}
