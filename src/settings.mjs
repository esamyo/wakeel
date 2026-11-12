/**
 * Wakeel — optional runtime settings (v1.5.0).
 *
 * `config/settings.json` is optional: a missing, empty or malformed file falls
 * back to the documented defaults. Reading settings must never make a job or
 * the watchdog fail. `config/settings.example.json` is the template to copy.
 *
 * Telegram is deliberately OFF (`notify.telegram=false`). The hook is a generic
 * external command template and is only executed when the owner turns it on.
 */
import fs from 'node:fs';
import { SETTINGS_PATH } from './config.mjs';

export { SETTINGS_PATH };

export const DEFAULT_SETTINGS = Object.freeze({
  version: 1,
  notify: {
    windows: true,
    telegram: false,
    telegram_command: '',
    telegram_args: ['send', '--target', '<chat-id>', '--text', '{text}'],
    command_cwd: '',
  },
  watchdog: {
    resume_limit: 3,
    network_resume_window_minutes: 120,
    poll_minutes: 5,
    max_concurrent: 3,
  },
});

function merge(base, extra) {
  if (!extra || typeof extra !== 'object' || Array.isArray(extra)) return base;
  const out = { ...base };
  for (const [key, value] of Object.entries(extra)) {
    if (value && typeof value === 'object' && !Array.isArray(value) && base[key] && typeof base[key] === 'object') {
      out[key] = merge(base[key], value);
    } else if (value !== undefined) {
      out[key] = value;
    }
  }
  return out;
}

/** @returns {typeof DEFAULT_SETTINGS} settings merged over the defaults. */
export function loadSettings(file = SETTINGS_PATH) {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    return merge(DEFAULT_SETTINGS, parsed);
  } catch {
    return DEFAULT_SETTINGS;
  }
}

/** Positive integer setting with a sane fallback. */
export function settingInt(value, fallback) {
  const numeric = Number(value);
  return Number.isInteger(numeric) && numeric > 0 ? numeric : fallback;
}
