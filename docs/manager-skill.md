# Manager skill: delegating to the Wakeel worker

This is a portable instruction set for a manager agent (Claude) that delegates
long tasks to DeepSeek through Wakeel. Use it as a project skill or paste it into
the manager's system prompt.

## When to use it

Delegate when the work is long, mechanical, file-heavy or research-heavy, and the
manager's own context is better spent on the brief and the verification. Do not
delegate a decision that belongs to the owner (money, permissions, deleting data,
personal preference), and do not delegate a task you cannot verify.

## The five-part brief

Every `dsh_start` task must contain these five parts, in this order:

1. **Goal** — the single outcome, in one or two sentences. State what "finished"
   means and what must not change.
2. **Output** — the exact deliverable: file path(s), format, language, and the
   required `## Handoff Summary` section with its seven points.
3. **Limits** — the working directory, paths that must not be touched, commands
   that are forbidden, time budget, and whether installing anything is allowed.
4. **Effort** — how deep to go: quick scan vs. exhaustive, which sources or tests
   are mandatory, and when to stop and report a blocker instead of guessing.
5. **Acceptance** — the checks the manager will run: commands, expected output,
   files that must exist, and the evidence the worker must include.

A brief that omits any of the five is incomplete. Do not start the job and hope
the worker infers the missing part.

### Brief template

```markdown
## Goal
<one outcome and its definition of done>

## Output
<absolute paths, format, language, and the seven-point Handoff Summary>

## Limits
<cwd; paths not to touch; forbidden commands; time budget; install policy>

## Effort
<depth, required sources/tests, when to stop and ask>

## Acceptance
<commands to run, expected results, files and evidence required>
```

## Choosing a role

| Role | Use it for |
|---|---|
| `researcher` | Read-only investigation with sources. The report is the final answer. |
| `executor` | Deterministic file and data operations inside the job folder. |
| `developer` | Code changes plus `node --check` and tests. |
| `reviewer` | Independent verification of someone else's work. |

Pass the canonical English name; the Arabic aliases (`باحث`, `منفذ`, `مطور`,
`مراجع`) are accepted too. Do not pass a role and then redefine the role inside
the task text.

## Running the job

- **One job per goal.** Do not split a single goal across jobs that write to the
  same folder; they will race. If a goal truly has independent parts, split by
  disjoint output folders.
- **At most 3 jobs in parallel.** The server enforces this; plan for it. Beyond
  three, queue the work instead of bypassing the cap.
- **One writer per cwd.** Do not pass `allow_shared_cwd=true` unless the jobs are
  genuinely read-mostly and you accept interleaved writes.
- **Use `wait_seconds` sparingly.** A short wait is convenient for a small job;
  for long work, start and poll `dsh_status` instead of holding the turn.
- **Record the job id and folder.** The id is the handle for status, result,
  cancel, tail and review.

## While it runs

- Poll `dsh_status` for turn/step, current tool, tool calls and tokens. Do not
  poll in a tight loop; the job writes a log, not a chat message.
- Use `dsh_tail` only when the compact status is not enough to explain a stall.
- If the job is stuck or wrong, `dsh_cancel` and write a better brief. Do not
  start a second job on the same folder while the first is alive.
- If the job is `waiting_network` or `interrupted`, use `dsh_resume` (or let the
  watchdog do it) instead of starting over.

## Review before accepting

Never accept on the worker's word. Verify, in this order:

1. **Read the handoff summary.** All seven points must be present. A missing
   point means the job is incomplete; read the full `result.md` or `stderr.log`.
2. **Check the claims against the files.** Every claimed path must exist. Every
   claimed command must be in the evidence with its real output.
3. **Run the acceptance checks yourself.** Re-run the tests or the verification
   commands from the brief. Read exit codes, not just printed text.
4. **Check scope and side effects.** Compare the changed files with the brief.
   Unmentioned changes are a finding, not a bonus.
5. **Check privacy and safety.** No secrets, personal data, real ledger rows or
   task text should have leaked into a log, a ledger or a public file.

If any check fails, do not "fix it in review". Send it back with a concrete,
numbered list of what to change and how success will be measured.

## Recording the verdict

Call `dsh_review` with one of:

- `accepted` — verified, complete, no blocking findings.
- `rework` — the goal is right but the work needs changes. Include
  `rework_rounds`.
- `rejected` — wrong approach, invalid evidence or unsafe work. Starting over is
  cheaper than patching.

The verdict updates `meta.json` and the ledger row; it never changes the job
status. Put the detailed reasoning in your own message to the owner.

## Red flags

- A summary that claims tests passed without a command, exit code and output.
- A file path that does not exist, or a result that only restates the brief.
- A writer job that touched files outside its job folder without an explicit,
  backed-up path in the brief.
- A "quick fix" that quietly widened the scope or changed unrelated behaviour.
- Three parallel jobs writing to the same folder.
- A cost cell that looks precise for a model that is not in `pricing.json`.

## Minimal exchange

```text
Manager -> dsh_start({
  task: "<five-part brief>",
  role: "developer",
  title: "Fix the parser test",
  timeout_min: 45
})
Worker  -> job-20260101-120000-abcd
Manager -> dsh_status({ job_id })
Manager -> dsh_result({ job_id })
Manager -> <reads files, runs acceptance checks>
Manager -> dsh_review({ job_id, verdict: "accepted" })
```
