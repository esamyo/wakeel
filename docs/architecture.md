# Wakeel architecture

Wakeel is a thin control plane around the DeepSeek Harness (DSH) CLI. The MCP
server never runs a model itself. It writes a job folder, starts a detached
runner, and later reads the folder back. Everything durable is a file.

```
Claude Desktop / MCP client
        │  stdio (JSON-RPC)
        ▼
src/server.mjs  ── dsh_start ──► src/job-runner.mjs (detached)
        │                              │
        │                              ├─ dsh --profile headless --json -
        │                              │     stdin  = task.txt
        │                              │     stdout = stdout.log
        │                              │     stderr = stderr.log
        │                              ▼
        │                         meta.json + result.md
        │                              │
        └──── dsh_status / result ◄────┘
                                       │
                              ledger.csv (privacy-safe row)
```

## A job folder

`WAKEEL_JOBS_DIR/<job_id>/` is the single source of truth:

| File | Meaning |
|---|---|
| `task.txt` | Exact text handed to DSH: role template (optional) + brief + save protocol + handoff suffix. |
| `user-task.txt` | The raw brief, used when a resume rebuilds the original task. |
| `stdout.log` | Raw NDJSON events from `dsh --json`. |
| `stderr.log` | DSH diagnostics, reasoning stream and ledger errors. |
| `result.md` | The final answer extracted from the event stream. |
| `meta.json` | Status, times, exit code, tokens, session id, cwd, role, permission mode, review. |
| `role-overlay.yml` | Per-job DSH `--patch` file; exists only for role jobs. |
| `progress.md` | Last copy of `<cwd>/.wakeel/progress.md` at finalization. |
| `cancel.requested` | Marker written by `dsh_cancel`; the runner also checks it before starting. |
| `runner.log` | Startup errors of the detached runner. |

There is no shared in-memory state between the server and the runner. That is why
either process can restart at any time.

## Lifecycle

1. `dsh_start` validates the task, role, cwd, category, timeout and guards
   (concurrency, cwd lock, origin depth). It creates the folder and writes
   `task.txt`, `user-task.txt` and a `running` `meta.json`.
2. The server spawns `job-runner.mjs` detached with `stdio: ignore` and returns a
   job id. With `wait_seconds`, the server polls `meta.json` and may return the
   full result payload instead.
3. The runner opens `task.txt` as the child's stdin file descriptor, appends
   stdout/stderr to the job logs, records the runner and DSH PIDs, and enforces
   the timeout by killing the process tree.
4. At the end the runner parses the event stream, writes `result.md`, copies the
   progress checkpoint, writes one terminal status and then appends the ledger
   row. A network/API failure is parked as `waiting_network` instead of failing.
5. Every reader (`dsh_status`, `dsh_result`, the watchdog) reconciles a `running`
   record whose owner PID is gone before answering.

## Roles and sandbox enforcement

A role is a template plus a policy, not a prompt suggestion. For a role job the
server writes `role-overlay.yml` and passes it to DSH as `--patch`:

```yaml
- id: sandbox-policy
  name: "@deepseek-ai/dsh-sandbox-policy"
  config:
    mode: read-only            # or workspace-write
    workspaceRoot: '<job cwd>'
- id: approval
  name: "@deepseek-ai/dsh-user-approval"
  config:
    policy: never
- id: permission
  name: "@deepseek-ai/dsh-permission-presets"
  config:
    defaultPreset: read-only   # or workspace-write
```

The overlay is applied after the profile layer, so it wins for that process
without editing the user's profile. `DSH_PERMISSION_MODE` is also set for the
child as a second, explicit signal.

Canonical role names are English; the four Arabic names are aliases that resolve
to the same policy:

| Canonical | Alias | Category | Sandbox |
|---|---|---|---|
| researcher | باحث | research | read-only |
| executor | منفذ | files | workspace-write |
| developer | مطور | code | workspace-write |
| reviewer | مراجع | review | read-only |

Read-only roles cannot write `progress.md`. Their resume source is the event log,
and the resume prompt says so.

## Resilience

`src/wakeel.mjs` owns recovery so the MCP tool, the runner, the reconciler and
the watchdog take identical decisions.

- **Classification.** A failed run whose structured DSH code is `TRANSPORT`,
  `TIMEOUT`, `RATE_LIMIT`, `SERVER` or `HTTP_5xx`, or whose text matches Node
  network errors, becomes `waiting_network` with evidence saved in `meta.json`.
- **Dead runner.** A `running` record with no live PID becomes:
  - `done` if the log already contains a completed final turn;
  - `waiting_network` if the log shows a network failure;
  - `interrupted` otherwise, with a cause derived from Windows System events
    (`power_loss`, `reboot`, `lid_hibernate`, `sleep`, `crash`).
- **Resume.** A resume creates a new job that carries the original task, role,
  cwd, category and timeout, a resume header, the saved progress file and a
  digest of the last 40 events. If `meta.session_id` is valid, DSH is started
  with `--session-id` to continue the persisted session. The source job becomes
  `resumed`; the successor records `resumed_from` and its attempt number.
- **Attempt cap.** The first run is attempt 1 and at most 3 real attempts run.
  A lid/sleep pause does not consume an attempt.
- **Eligibility.** A network job is eligible for two hours by default and must
  be online; an interrupted job is eligible while attempts remain. Expired jobs
  are finalized as `failed` with a reason.

## Watchdog

`src/wakeel-watchdog.mjs` is a separate process so it works when Claude and the
MCP server are closed. One pass:

1. probe `https://api.deepseek.com/` with a keyless HTTPS request; offline means
   no job is touched;
2. reconcile runners that died;
3. finalize intermediate jobs that can never resume;
4. resume eligible jobs oldest-first, under the concurrency cap and the cwd lock;
5. append one line to `watchdog.log`.

A PID-file lock prevents overlapping passes. The watchdog is optional; the MCP
server performs the same reconciliation whenever a tool reads a job. See
`docs/setup-windows.md` for scheduling it.

## Ledger

`WAKEEL_LEDGER` is one UTF-8 (BOM) CSV with one row per terminal job:

```
job_id, date, category, status, minutes,
input_tokens, output_tokens, cache_read_tokens, cache_write_tokens,
peak, cost_local, cost_usd, tool_calls, model, review, rework_rounds, resumed_from
```

Privacy is a hard rule: only identifiers, dates, counters and enums are copied.
Task text, titles, working directories and result text never enter the ledger.
Writes are idempotent by `job_id`, guarded by a lock file and performed with a
temporary file plus rename. A ledger failure is reported to the job's
`stderr.log` and never changes the job status.

## Cost model

Prices live in `config/pricing.json` as USD per million tokens. Peak is decided
from one instant, `started_at` or `created_at`, using half-open UTC windows.
`cache_write` is billed at the input rate. An unknown model leaves both cost
cells empty rather than guessing. The optional local currency is a code plus a
rate in the same file; with it disabled only USD is reported. The ledger column
is `cost_local`, and tool payloads name the currency explicitly.

## Guards

- **Concurrency:** at most 3 live jobs by default (`settings.watchdog.max_concurrent`
  can lower it).
- **cwd lock:** live jobs are compared by canonical path; a second job on the
  same folder is refused unless `allow_shared_cwd=true`.
- **Origin depth:** a server started inside a job inherits a job id and depth
  marker; a nested start is refused at depth 2.
- **Timeouts:** per job, capped at 24 hours.
- **Safe ids:** job ids must match `[A-Za-z0-9._-]{4,80}`, which keeps every
  folder operation inside the jobs root.
