# Windows setup

Wakeel is a local stdio MCP server. This guide covers Node.js, DeepSeek Harness
(DSH), Claude Desktop registration, optional notifications and the watchdog.
Commands are PowerShell; replace every `<...>` placeholder with your own values.

## 1. Node.js

Install Node.js 20 LTS or newer (the 24.x line is what the current release is
tested on). Verify:

```powershell
node --version
npm --version
```

Node must be on `PATH` for both your terminal and Claude Desktop. If Claude
Desktop cannot find it, use the absolute path to `node.exe` in the MCP config.

## 2. DeepSeek Harness

Install DSH the way your distribution provides it. If it is distributed as an
npm package, the usual global install is:

```powershell
npm install -g @deepseek-ai/dsh
dsh --version
```

Wakeel does not need a browser, a port or a login. It starts DSH as
`node <bin.js> --profile headless`. It finds the entry point from the npm global
root automatically. If detection fails, set `WAKEEL_DSH_ENTRY` to the absolute
path of the package's `lib/bin.js`.

Confirm the `headless` profile exists (the exact location is `DSH_HOME`, usually
`%USERPROFILE%\.dsh`):

```powershell
Get-ChildItem "$env:USERPROFILE\.dsh\profiles\headless"
```

Wakeel never reads or writes the DSH credentials file. DSH must already be
authenticated for the profile you use.

## 3. Get Wakeel and run the tests

```powershell
git clone https://github.com/esamyo/wakeel.git C:\tools\wakeel
cd C:\tools\wakeel
npm install
npm test
npm run privacy
```

The tests use a stub DSH and spend no tokens. A pass prints a `SUMMARY` line for
each suite and exits with code 0.

## 4. Register the MCP server in Claude Desktop

Open `claude_desktop_config.json` (in `%APPDATA%\Claude` for a normal Windows
install) and add a server entry. Use absolute paths:

```json
{
  "mcpServers": {
    "wakeel": {
      "command": "node",
      "args": ["C:\\tools\\wakeel\\src\\server.mjs"],
      "env": {
        "WAKEEL_HOME": "C:\\Users\\<you>\\wakeel",
        "WAKEEL_DSH_ENTRY": "C:\\Users\\<you>\\AppData\\Roaming\\npm\\node_modules\\@deepseek-ai\\dsh\\lib\\bin.js"
      }
    }
  }
}
```

`WAKEEL_DSH_ENTRY` is optional when auto-detection works. If `node` is not on
Claude's `PATH`, use `"command": "C:\\Program Files\\nodejs\\node.exe"`.

Close Claude Desktop completely (including the tray icon) and reopen it. The
Wakeel tools should appear in the tool picker. If they do not, check the Claude
Desktop MCP log and run the server manually in a terminal to see its stderr:

```powershell
node C:\tools\wakeel\src\server.mjs
```

A healthy start prints a line like
`[wakeel] wakeel 1.5.0 ready — jobs=... dsh=... profile=headless`. The process
then waits for JSON-RPC on stdin; `Ctrl+C` stops it.

## 5. Optional settings

Copy the example and edit it:

```powershell
Copy-Item config\settings.example.json config\settings.json
```

- `notify.windows` (default `true`) shows a Windows toast when a job ends.
- `notify.telegram` (default `false`) runs an external command template. Set
  `telegram_command` and `telegram_args`; `{title}` and `{text}` are substituted.
  Wakeel never ships a chat id or a credential.
- `watchdog.resume_limit` (default 3), `network_resume_window_minutes` (120),
  `poll_minutes` (5) and `max_concurrent` (3) tune recovery.

Settings are optional: a missing or malformed file falls back to the documented
defaults and never fails a job.

## 6. Optional watchdog

The watchdog reconciles and resumes jobs while Claude is closed. Run one pass
manually first:

```powershell
node src\wakeel-watchdog.mjs
```

It prints a JSON report and appends one line to
`<WAKEEL_HOME>\jobs\watchdog.log`. Then schedule it every 5 minutes with Task
Scheduler, or place a copy of `src\wakeel-watchdog.vbs` in your Startup folder.
The VBS launcher expects `wakeel-watchdog.mjs` next to it; if you copy it
elsewhere, set `WAKEEL_SRC` to the repository's `src` folder.

Example Task Scheduler action:

```
Program:   C:\Program Files\nodejs\node.exe
Arguments: C:\tools\wakeel\src\wakeel-watchdog.mjs
Start in:  C:\tools\wakeel
```

Use the same `WAKEEL_*` environment variables that Claude Desktop uses, or the
watchdog will look at a different data folder.

## 7. First job

Ask Claude to use `dsh_start` with a short task, for example a one-minute file
inventory in a test folder. Then check:

```powershell
$job = "<job_id>"
Get-ChildItem "$env:USERPROFILE\wakeel\jobs\$job"
Get-Content "$env:USERPROFILE\wakeel\jobs\$job\meta.json" -Raw
Get-Content "$env:USERPROFILE\wakeel\jobs\$job\result.md" -Raw
```

A finished job has `"status": "done"` and `"exit_code": 0`. A `failed` or
`timeout` job keeps the logs and can be inspected or resumed.

## Troubleshooting

| Symptom | Check |
|---|---|
| Tools missing in Claude | Full app restart after editing the config; absolute `node` path; Claude MCP log. |
| `DSH entry not found` | Set `WAKEEL_DSH_ENTRY` to the real `lib/bin.js`, or fix the npm global install. |
| Job immediately fails | Read `stderr.log`; usually a missing profile, missing credentials or a changed CLI flag. |
| Cost cells are empty | The model key is not in `config/pricing.json`; add it rather than guessing. |
| Jobs land in the wrong folder | `WAKEEL_HOME` differs between the client and the watchdog. |
| `EPERM` on spawn | A security product is blocking process creation; allow `node.exe` and the DSH entry. |

## Uninstall

Stop Claude Desktop, remove the `wakeel` entry from the MCP config, delete the
scheduled task or Startup shortcut, and delete the repository folder. The data
folder (`WAKEEL_HOME`) contains job folders and the ledger; remove it only after
you have reviewed what you want to keep.
