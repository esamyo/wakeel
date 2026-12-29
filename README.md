# Wakeel

**Wakeel — Claude manages, DeepSeek works.**

Wakeel is a local [MCP](https://modelcontextprotocol.io) server that lets Claude
delegate tasks to **DeepSeek Harness (DSH)** as headless background jobs. Claude
stays the manager: it writes the brief, watches progress, checks the evidence and
accepts or rejects the result. DeepSeek does the long execution work.

The server runs over stdio inside Claude Desktop (or any MCP client). Every job
is a separate `dsh --profile headless` process with its own folder on disk, so a
job survives a tool call, a Claude restart or an MCP server restart.

## Why

- **Cheaper execution.** Long, mechanical work runs on DeepSeek while Claude
  keeps the high-value reasoning and verification.
- **Claude keeps verification.** Wakeel never marks a job accepted. A human or
  Claude reads the result and records a review verdict.
- **No browser automation.** Wakeel talks to the DSH CLI directly; there is no
  web UI to drive and no browser session to keep alive.
- **Durable by construction.** Task, logs, result and status live in a folder,
  so the manager can reconnect and continue after a crash.

## Features

- **Background jobs** with progress fields (turn, step, current tool, tool calls,
  tokens so far, last activity), blocking wait and a 3-job concurrency cap.
- **Roles with enforced sandbox permissions.** `researcher`, `executor`,
  `developer` and `reviewer`; Arabic aliases (`باحث`, `منفذ`, `مطور`, `مراجع`)
  still work. Each role pins `read-only` or `workspace-write` through a per-job
  DSH `--patch` overlay instead of editing the user's profile.
- **Resilience.** A failed run caused by a network/API interruption is parked as
  `waiting_network`, a killed runner becomes `interrupted`, and `dsh_resume`
  continues the original task with the saved progress file, the last 40 events
  and (when possible) the persisted DSH session. Real attempts are capped at 3.
- **Watchdog.** A separate process reconciles dead runners, expires jobs that can
  no longer resume, and resumes eligible jobs when the network is back.
- **Privacy-safe ledger.** One CSV row per finished job with identifiers,
  counters, timestamps and costs; never task text, titles, paths or results.
- **Cost model.** USD per million tokens from `config/pricing.json`, peak and
  off-peak windows, and an optional local currency (SAR at 3.75 in the example).
- **cwd lock.** Two jobs cannot write to the same working directory unless
  `allow_shared_cwd=true` is passed.
- **Loop guard.** A `dsh_start` issued from inside a job is refused at depth 2.

## Quick start (Windows)

Requirements: Node.js 20 or newer and a working DSH installation with a
`headless` profile.

```powershell
git clone https://github.com/esamyo/wakeel.git
cd wakeel
npm install
node src/server.mjs
```

The server waits on stdio for an MCP client. To use it from Claude Desktop,
register it in `claude_desktop_config.json` with absolute paths for your machine:

```json
{
  "mcpServers": {
    "wakeel": {
      "command": "node",
      "args": ["C:\\path\\to\\wakeel\\src\\server.mjs"],
      "env": {
        "WAKEEL_HOME": "C:\\Users\\<you>\\wakeel"
      }
    }
  }
}
```

Close Claude Desktop completely and reopen it after changing the file. See
[`docs/setup-windows.md`](docs/setup-windows.md) for the full setup, optional
notifications and the watchdog.

## Example session

A short three-step flow: Claude starts a background job, watches it, then reads
the result and records a verdict. The task and job id are placeholders.

```text
1. Start the job (DeepSeek runs it in the background)

dsh_start({
  "task": "Summarize every CSV file in ./data into one markdown report.",
  "role": "researcher",
  "title": "Data summary"
})
-> { "id": "job_1234abcd", "status": "running", ... }

2. Follow progress until it finishes

dsh_status({ "job_id": "job_1234abcd" })
-> { "status": "running", "progress": { "turn": 3, "step": "summarize",
     "current_tool": "read_file", "tool_calls": 7, "tokens": 4200 } }

(Pass wait_seconds to dsh_start to block up to 120 seconds and get the
result payload in the same call when the job finishes in time.)

3. Read the result and record the verdict

dsh_result({ "job_id": "job_1234abcd" })
-> { "status": "succeeded", "result": "...", "result_path": "...\result.md" }

dsh_review({ "job_id": "job_1234abcd", "verdict": "accepted" })
```

Wakeel never accepts a job on its own: the `accepted`, `rework` or `rejected`
verdict is always recorded by the manager after reading the evidence.

## Tools

| Tool | What it does |
|---|---|
| `dsh_start` | Start a job: task, optional role, cwd, title, category, timeout, shared-cwd flag, wait budget. Returns a job id, or the result payload if it finishes within `wait_seconds`. |
| `dsh_resume` | Resume a `waiting_network` or `interrupted` job. Same role, cwd, category and timeout; saved progress and event digest included. |
| `dsh_status` | One job, or the 20 most recent, with status, progress, tokens, cost and resume state. |
| `dsh_result` | The final answer. Long answers are condensed to the seven-point handoff, with the full `result.md` path. |
| `dsh_cancel` | Kill the whole process tree and mark the job `cancelled`. |
| `dsh_tail` | The last lines of a job log. |
| `dsh_review` | Record `accepted`, `rework` or `rejected` in `meta.json` and the ledger row. |

## Roles and permissions

| Role | Arabic alias | Category | Sandbox |
|---|---|---|---|
| `researcher` | `باحث` | research | `read-only` |
| `executor` | `منفذ` | files | `workspace-write` |
| `developer` | `مطور` | code | `workspace-write` |
| `reviewer` | `مراجع` | review | `read-only` |

Templates live in `roles/`; English file names are canonical and Arabic file
names are kept for compatibility. A role also selects a default cwd under
`WAKEEL_HOME\workspaces\<job_id>` when the caller does not pass one.

## Configuration

All paths are environment-based; nothing is tied to one machine.

| Variable | Default | Purpose |
|---|---|---|
| `WAKEEL_HOME` | `%USERPROFILE%\wakeel` | Root data folder. |
| `WAKEEL_JOBS_DIR` | `<WAKEEL_HOME>\jobs` | One folder per job. |
| `WAKEEL_TRIALS_ROOT` | `<WAKEEL_HOME>\workspaces` | Automatic cwd for role jobs. |
| `WAKEEL_LEDGER` | `<WAKEEL_HOME>\ledger.csv` | Metrics ledger. |
| `WAKEEL_SETTINGS` | `<repo>\config\settings.json` | Optional runtime settings. |
| `WAKEEL_PRICING` | `<repo>\config\pricing.json` | Price table and local currency. |
| `WAKEEL_DSH_ENTRY` | detected from npm global root | Absolute path of DSH's `bin.js`. |
| `WAKEEL_PROFILE` | `headless` | DSH profile name. |
| `WAKEEL_MODEL` | detected from the profile | Model key used for cost lookup. |

Copy `config/settings.example.json` to `config/settings.json` to customise
notifications and watchdog limits. Windows toasts are on by default; the
optional Telegram hook is off and needs an external command template.

The local currency is also configuration:

```json
"local_currency": { "code": "SAR", "usd_rate": 3.75, "enabled": true }
```

Set `enabled` to `false` to report USD only. The ledger column is
`cost_local`, so the currency name is never baked into the schema.

## Safety notes

- **Roles are enforced, not suggested.** The generated `role-overlay.yml` pins
  the DSH sandbox mode and sets `approval.policy: never` for that job only.
- **Read-only means read-only.** Researcher and reviewer jobs cannot write
  `progress.md`; their resume source is the event log.
- **No secrets in the ledger.** A row never contains a task, title, path,
  result, email, key or token.
- **Wakeel does not send messages, publish text, buy anything, make payments or
  log in anywhere.** Notifications are local toasts unless the owner explicitly
  enables an external notifier.
- **Deletion is a human decision.** The role templates require the Recycle Bin
  plus a log entry, and only for items named in the brief.
- **The cwd lock is advisory.** It prevents concurrent writes by live jobs on
  the same folder; it is not a security boundary.
- **Keep the MCP server local.** It spawns a local CLI with the permissions the
  job requested; do not expose it on a network port.

## Limitations

- **Windows-focused.** Toasts, `taskkill`, power/boot event classification and
  the Startup launcher are Windows features. The job, role, ledger and resume
  logic is portable, but those integrations degrade gracefully elsewhere.
- **DSH is pre-release.** CLI flags, the NDJSON event shape and the
  `headless` profile may change between releases. Wakeel pins 1.5.0 behaviour and
  is tested against a stub, not against a live model.
- **Costs are estimates.** Prices must be kept in `config/pricing.json`; an
  unknown model deliberately reports an empty cost instead of a guess.
- **One machine, three jobs.** There is no distributed queue. The concurrency
  cap, the cwd lock and the depth guard are local guards.

## Development

```powershell
npm test
npm run privacy
```

The test suite uses only `test/test-stub-dsh.mjs`; it never starts a real DSH
process and never spends a token. It runs the MCP server in-process through the
SDK's in-memory transport, so it also works on locked-down hosts that forbid
named pipes.

## License

Wakeel is free and open source for individuals under the [PolyForm Noncommercial License 1.0.0](LICENSE).
Commercial use requires a commercial license from esamyo — open an issue at
<https://github.com/esamyo/wakeel/issues> or contact [@esamyo](https://github.com/esamyo) on GitHub.
See [COMMERCIAL.md](COMMERCIAL.md) and [NOTICE.md](NOTICE.md).

---

Designed by Esam · Built with Claude (Anthropic) + DeepSeek
