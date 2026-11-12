/**
 * Wakeel — runtime configuration.
 *
 * Every path is derived from environment variables, so the same code runs on
 * any Windows machine (and mostly on macOS/Linux) without edits:
 *
 *   WAKEEL_HOME          root data folder. Default: %USERPROFILE%\wakeel
 *   WAKEEL_JOBS_DIR      one folder per job. Default: <WAKEEL_HOME>\jobs
 *   WAKEEL_TRIALS_ROOT   default cwd for role jobs. Default: <WAKEEL_HOME>\workspaces
 *   WAKEEL_LEDGER        privacy-safe metrics CSV. Default: <WAKEEL_HOME>\ledger.csv
 *   WAKEEL_SETTINGS      optional settings.json. Default: <repo>\config\settings.json
 *   WAKEEL_PRICING       price table. Default: <repo>\config\pricing.json
 *   WAKEEL_DSH_ENTRY     absolute path of the DSH CLI entry (bin.js). Detected
 *                        from the npm global root when omitted.
 *   WAKEEL_PROFILE       DSH profile name. Default: headless
 *
 * Nothing here reads a credential or a personal folder.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const SRC_DIR = path.dirname(fileURLToPath(import.meta.url));

/** Repository root (the folder that contains src/, roles/, config/). */
export const REPO_ROOT = path.dirname(SRC_DIR);

/** Absolute folder that holds the role templates. */
export const ROLES_DIR = path.join(REPO_ROOT, 'roles');

/** Absolute folder that holds editable configuration files. */
export const CONFIG_DIR = path.join(REPO_ROOT, 'config');

function resolvePath(value, fallback) {
  const raw = typeof value === 'string' ? value.trim() : '';
  return path.resolve(raw || fallback);
}

/** Root data folder. Created lazily by the server and the runner. */
export const WAKEEL_HOME = resolvePath(process.env.WAKEEL_HOME, path.join(os.homedir(), 'wakeel'));

/** Root that holds one sub-folder per job. */
export const JOBS_ROOT = resolvePath(process.env.WAKEEL_JOBS_DIR, path.join(WAKEEL_HOME, 'jobs'));

/** Default working directory for a job that does not pass `cwd`. */
export const DEFAULT_CWD = WAKEEL_HOME;

/** Root used to create an automatic working folder for role jobs. */
export const TRIALS_ROOT = resolvePath(process.env.WAKEEL_TRIALS_ROOT, path.join(WAKEEL_HOME, 'workspaces'));

/** Privacy-safe metrics ledger. */
export const LEDGER_PATH = resolvePath(process.env.WAKEEL_LEDGER, path.join(WAKEEL_HOME, 'ledger.csv'));

/** Optional runtime settings; `config/settings.example.json` is the template. */
export const SETTINGS_PATH = resolvePath(process.env.WAKEEL_SETTINGS, path.join(CONFIG_DIR, 'settings.json'));

/** Editable price table. */
export const PRICING_PATH = resolvePath(process.env.WAKEEL_PRICING, path.join(CONFIG_DIR, 'pricing.json'));

/** @returns {string} DSH profile name used for every job. */
export function profileName() {
  const value = typeof process.env.WAKEEL_PROFILE === 'string' ? process.env.WAKEEL_PROFILE.trim() : '';
  return value || 'headless';
}

let cachedNpmRoot = null;

/** Ask npm for its global root once; never throws and never prompts. */
function npmGlobalRoot() {
  if (cachedNpmRoot !== null) return cachedNpmRoot;
  cachedNpmRoot = '';
  const command = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  try {
    const result = spawnSync(command, ['root', '-g'], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 10_000,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    if (result.status === 0) cachedNpmRoot = String(result.stdout || '').trim();
  } catch {
    cachedNpmRoot = '';
  }
  return cachedNpmRoot;
}

/**
 * Resolve the DeepSeek Harness CLI entry point.
 *
 * Spawning `node <bin.js>` directly (instead of the `dsh.cmd` shim) removes all
 * cmd.exe quoting rules from the picture, which keeps paths with spaces and
 * non-ASCII task text safe.
 *
 * @returns {string} absolute path of dsh's bin.js (possibly not yet installed)
 */
export function resolveDshEntry() {
  const candidates = [];
  const explicit = typeof process.env.WAKEEL_DSH_ENTRY === 'string' ? process.env.WAKEEL_DSH_ENTRY.trim() : '';
  if (explicit) {
    const resolved = path.resolve(explicit);
    if (fs.existsSync(resolved)) return resolved;
    candidates.push(resolved);
  }

  const roots = [];
  const npmRoot = npmGlobalRoot();
  if (npmRoot) roots.push(npmRoot);
  const appData = process.env.APPDATA || '';
  if (appData) roots.push(path.join(appData, 'npm', 'node_modules'));
  for (const root of roots) {
    candidates.push(path.join(root, '@deepseek-ai', 'dsh', 'lib', 'bin.js'));
    candidates.push(path.join(root, '@deepseek-ai', 'dsh', 'lib', 'bin.cjs'));
  }

  for (const candidate of candidates) {
    if (candidate && fs.existsSync(candidate)) return candidate;
  }
  return candidates[0] || path.join('node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js');
}

/** Backwards-compatible alias used by the job helpers. */
export const resolveDshBin = resolveDshEntry;
