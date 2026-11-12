/**
 * Wakeel — watchdog (v1.5.0).
 *
 * Run by Windows Task Scheduler every 5 minutes and at logon through the hidden
 * Startup VBS. It is deliberately a separate process: it must work when Claude
 * and the MCP server are closed.
 *
 * One pass:
 *   1. probe https://api.deepseek.com/ without a key; offline = no change;
 *   2. reconcile runners that died (power loss, lid, sleep, reboot, crash);
 *   3. expire waiting_network/interrupted jobs that can never resume;
 *   4. resume eligible jobs (oldest first) up to 3 concurrent and one job per cwd;
 *   5. append one line to <jobs>\watchdog.log. *
 * Manual run:
 *   node wakeel-watchdog.mjs
 * Exit code 0 means the pass completed (even if it started no resume).
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { JOBS_ROOT, isPidAlive, nowIso } from './job-lib.mjs';
import { appendWatchdogLog, runWatchdogOnce } from './wakeel.mjs';
import { loadSettings } from './settings.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const LOCK = path.join(JOBS_ROOT, '.watchdog.lock');

/**
 * The scheduler fires every 5 minutes; a slow pass must not overlap itself.
 * The lock is a PID file and is considered stale when that PID is gone, so a
 * killed watchdog never blocks the next one.
 */
function acquireLock() {
  try {
    fs.mkdirSync(JOBS_ROOT, { recursive: true });
    if (fs.existsSync(LOCK)) {
      const owner = Number(String(fs.readFileSync(LOCK, 'utf8')).trim());
      if (isPidAlive(owner)) return null;
    }
    fs.writeFileSync(LOCK, String(process.pid), 'utf8');
    return () => {
      try {
        if (Number(String(fs.readFileSync(LOCK, 'utf8')).trim()) === process.pid) fs.rmSync(LOCK, { force: true });
      } catch {
        /* already gone */
      }
    };
  } catch {
    return () => {};
  }
}

const release = acquireLock();
if (!release) {
  appendWatchdogLog('another watchdog pass is still running; skipped');
  process.stdout.write(`${JSON.stringify({ ok: true, skipped: 'already_running', at: nowIso() })}\n`);
  process.exit(0);
}

try {
  const report = await runWatchdogOnce({ settings: loadSettings() });
  process.stdout.write(`${JSON.stringify({ ok: true, at: nowIso(), jobs_root: JOBS_ROOT, log: path.join(JOBS_ROOT, 'watchdog.log'), ...report }, null, 2)}\n`);
  process.exitCode = 0;
} catch (error) {
  const message = error && error.message ? error.message : String(error);
  appendWatchdogLog(`error: ${message}`);
  process.stderr.write(`wakeel-watchdog: ${message}\n`);
  process.exitCode = 1;
} finally {
  release();
}

// Keep the module path referenced so a future bundler does not drop it.
void HERE;
