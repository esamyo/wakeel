/**
 * Wakeel — fake DSH used only by the test suite.
 *
 * Speaks the same NDJSON dialect as `dsh --profile headless --json -`:
 *   session, status(step_start/step_end), thinking, tool_call, tool_result,
 *   text, final. Runtime and final text are steered from the task text:
 *     STUB_TOOL_MS=700 STUB_HOLD_MS=5000 STUB_FINAL=...
 *
 * It also dumps the DSH_WORKER_* env and cwd it received, which is how the
 * test proves the job depth reaches the child as parent+1.
 *
 * This file is a test fixture. It is never the real DSH entry point.
 */
import fs from 'node:fs';

const input = await new Promise((resolve) => {
  let text = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => {
    text += chunk;
  });
  process.stdin.on('end', () => resolve(text));
});

const numberFrom = (key, fallback) => {
  const match = new RegExp(`${key}=(\\d+)`).exec(input);
  return match ? Number(match[1]) : fallback;
};

const toolMs = numberFrom('STUB_TOOL_MS', Number(process.env.DSH_TEST_TOOL_MS) || 600);
const holdMs = numberFrom('STUB_HOLD_MS', Number(process.env.DSH_TEST_HOLD_MS) || 1200);
const finalMatch = /STUB_FINAL=([^\r\n]+)/.exec(input);
const finalText = (finalMatch ? finalMatch[1] : process.env.DSH_TEST_FINAL || 'STUB-FINAL').trim();
const exitCode = numberFrom('STUB_EXIT', Number(process.env.DSH_TEST_EXIT) || 0);

// 1.5.0: simulate a provider/network failure for test-resilience.mjs.
//   STUB_ERROR=<message>       fail once with this message
//   STUB_ERROR_CODE=TRANSPORT  structured DSH failure code (default TRANSPORT)
//   STUB_ERROR_ONCE=<path>     create this marker on the first failure; when it
//                              already exists the same task succeeds, so a
//                              resumed copy can complete.
const errorMatch = /STUB_ERROR=([^\r\n]+)/.exec(input);
const errorCodeMatch = /STUB_ERROR_CODE=([A-Za-z0-9_]+)/.exec(input);
const errorOnceMatch = /STUB_ERROR_ONCE=([^\r\n]+)/.exec(input);
const errorOncePath = errorOnceMatch ? errorOnceMatch[1].trim() : '';
let shouldFail = Boolean(errorMatch);
if (shouldFail && errorOncePath) {
  try {
    if (fs.existsSync(errorOncePath)) shouldFail = false;
    else fs.writeFileSync(errorOncePath, 'failed-once\n', 'utf8');
  } catch {
    /* keep the failure */
  }
}
const errorMessage = shouldFail
  ? (errorMatch ? errorMatch[1].trim() : 'DeepSeek Messages transport failed')
  : '';
const errorCode = shouldFail ? (errorCodeMatch ? errorCodeMatch[1].trim() : 'TRANSPORT') : '';

const dumpPath = process.env.DSH_TEST_DUMP;
if (dumpPath) {
  try {
    fs.writeFileSync(
      dumpPath,
      JSON.stringify(
        {
          depth: process.env.DSH_WORKER_DEPTH ?? null,
          job_id: process.env.DSH_WORKER_JOB_ID ?? null,
          cwd: process.cwd(),
          pid: process.pid,
          // Final command payload (added in 1.4.0 for test-roles.mjs).
          argv: process.argv.slice(2),
          permission_mode: process.env.DSH_PERMISSION_MODE ?? null,
          task_text: input,
          error_code: errorCode || null,
          error_message: errorMessage || null,
        },
        null,
        2,
      ) + '\n',
      'utf8',
    );
  } catch {
    /* the test will report the missing dump */
  }
}

const writeEvent = (event) => fs.writeSync(1, JSON.stringify(event) + '\n');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

writeEvent({ type: 'session', sessionId: `stub-session-${process.pid}` });
writeEvent({ type: 'status', phase: 'step_start', turn: 1, step: 1 });
writeEvent({ type: 'thinking', text: 'stub thinking' });
writeEvent({ type: 'tool_call', callId: 'call-1', tool: 'pwsh', input: { command: 'echo stub' } });
await sleep(toolMs);
writeEvent({ type: 'tool_result', callId: 'call-1', status: 'completed', result: 'stub tool ok' });
// Second call stays pending during the hold, so dsh_status must show it.
writeEvent({ type: 'tool_call', callId: 'call-2', tool: 'read', input: { file_path: 'stub.txt' } });
writeEvent({
  type: 'status',
  phase: 'step_end',
  turn: 1,
  step: 1,
  usage: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 15 },
});

if (shouldFail) {
  const failure = { code: errorCode, message: errorMessage };
  writeEvent({ type: 'status', phase: 'turn_end', turn: 1, reason: { kind: 'error', error: failure } });
  writeEvent({ type: 'error', message: errorMessage });
  writeEvent({ type: 'final', text: '', reason: { kind: 'error', error: failure } });
  process.stderr.write(`dsh: ${errorCode}: ${errorMessage}\n`);
  process.exit(1);
}

writeEvent({ type: 'status', phase: 'step_start', turn: 1, step: 2 });
await sleep(holdMs);
writeEvent({ type: 'tool_result', callId: 'call-2', status: 'completed', result: 'stub read ok' });
writeEvent({
  type: 'status',
  phase: 'step_end',
  turn: 1,
  step: 2,
  usage: { inputTokens: 20, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 25 },
});
writeEvent({ type: 'text', text: finalText });
writeEvent({ type: 'final', text: finalText, reason: { kind: 'completed' } });
process.exit(exitCode);
