/**
 * Wakeel — deterministic cost model for finished and running jobs.
 *
 * All prices live in `config/pricing.json` (USD per 1,000,000 tokens) so they
 * can be edited without touching code. Peak/off-peak selection is based on one
 * instant: the job's started_at, or created_at when started_at is missing.
 *
 * Peak windows are half-open [start, end) in UTC, Monday-Friday. A job that
 * starts exactly at 04:00 or 10:00 UTC is off-peak; one that starts at 03:59:59
 * is peak.
 *
 * The optional local currency is also configuration, not code: `local_currency`
 * carries its `code`, its `usd_rate` and an `enabled` flag. With the flag false
 * the ledger only reports USD. Unknown models are never guessed: their cost
 * stays empty (null) while `peak` is still reported.
 *
 * Cost rounding: the raw USD amount is rounded to 4 decimals, and the local
 * amount is computed from the *unrounded* USD then rounded to 4 decimals, so
 * converting a displayed USD value back never accumulates rounding drift.
 */
import fs from 'node:fs';
import { PRICING_PATH } from './config.mjs';

export { PRICING_PATH };

/** Number of decimal places used in the ledger and in tool payloads. */
export const COST_DECIMALS = 4;

/** Default peak rule, used only when pricing.json omits `peak_hours`. */
const DEFAULT_PEAK_HOURS = {
  timezone: 'UTC',
  weekdays: [1, 2, 3, 4, 5],
  windows: [
    { start: '01:00', end: '04:00' },
    { start: '06:00', end: '10:00' },
  ],
};

let cache = { file: null, mtimeMs: NaN, config: null };

/** Read and parse pricing.json; returns null (never throws) when unusable. */
export function loadPricing(file = PRICING_PATH) {
  try {
    const stat = fs.statSync(file);
    if (cache.file === file && cache.mtimeMs === stat.mtimeMs) return cache.config;
    const config = JSON.parse(fs.readFileSync(file, 'utf8'));
    cache = { file, mtimeMs: stat.mtimeMs, config };
    return config;
  } catch {
    return null;
  }
}

/** "HH:MM" -> minutes after midnight, or null when malformed. */
function parseClock(value) {
  const match = /^(\d{1,2}):(\d{2})$/.exec(String(value ?? '').trim());
  if (!match) return null;
  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  if (!Number.isInteger(hours) || !Number.isInteger(minutes)) return null;
  if (hours < 0 || hours > 24 || minutes < 0 || minutes > 59) return null;
  if (hours === 24 && minutes !== 0) return null;
  return hours * 60 + minutes;
}

/** A non-negative finite number, or 0. */
function count(value) {
  const numeric = Number(value);
  return Number.isFinite(numeric) && numeric >= 0 ? numeric : 0;
}

/** Round to 4 decimals; null for a non-finite input. */
export function round4(value) {
  if (!Number.isFinite(value)) return null;
  return Math.round(value * 10_000) / 10_000;
}

/** Fixed four-decimal text for the CSV, or '' when there is no cost. */
export function format4(value) {
  return value === null || value === undefined || !Number.isFinite(Number(value))
    ? ''
    : Number(value).toFixed(COST_DECIMALS);
}

/**
 * Whether an instant falls in a peak window.
 * @param {string|Date|null|undefined} startedAt ISO timestamp (UTC offsets honoured)
 * @param {object} [config] parsed pricing.json
 * @returns {boolean|null} null when the instant or the peak rule is unusable
 */
export function isPeak(startedAt, config = loadPricing()) {
  if (startedAt === null || startedAt === undefined || startedAt === '') return null;
  const date = startedAt instanceof Date ? startedAt : new Date(startedAt);
  if (Number.isNaN(date.getTime())) return null;
  const hours = config?.peak_hours || DEFAULT_PEAK_HOURS;
  if (!hours || !Array.isArray(hours.windows) || hours.windows.length === 0) return null;

  const day = date.getUTCDay();
  const isoDay = day === 0 ? 7 : day;
  const weekdays = Array.isArray(hours.weekdays)
    ? hours.weekdays.map((value) => Number(value))
    : DEFAULT_PEAK_HOURS.weekdays;
  if (!weekdays.includes(isoDay)) return false;

  const minute =
    date.getUTCHours() * 60 +
    date.getUTCMinutes() +
    date.getUTCSeconds() / 60 +
    date.getUTCMilliseconds() / 60_000;
  for (const window of hours.windows) {
    const start = parseClock(window?.start);
    const end = parseClock(window?.end);
    if (start === null || end === null) continue;
    if (minute >= start && minute < end) return true;
  }
  return false;
}

/** USD-per-million-token rates for one model and one price regime. */
export function ratesFor(model, peak, config = loadPricing()) {
  const key = typeof model === 'string' ? model.trim() : '';
  if (!key || !config?.models || typeof config.models !== 'object') return null;
  const entry = config.models[key];
  if (!entry) return null;
  const table = peak ? entry.peak : entry.off_peak;
  if (!table) return null;
  const cacheHit = Number(table.cache_hit);
  const input = Number(table.input);
  const output = Number(table.output);
  if (![cacheHit, input, output].every((value) => Number.isFinite(value) && value >= 0)) return null;
  return { cache_hit: cacheHit, input, output };
}

/**
 * Optional local-currency definition: `{code, rate}` or null.
 * Accepts the historical `usd_to_sar` key as a rate-only fallback.
 */
export function localCurrency(config = loadPricing()) {
  const local = config?.local_currency;
  const enabled = local ? local.enabled !== false : config?.usd_to_sar !== undefined;
  const numeric = Number(local?.usd_rate ?? local?.rate ?? config?.usd_to_sar);
  if (!enabled || !Number.isFinite(numeric) || numeric <= 0) return null;
  const code = typeof local?.code === 'string' && local.code.trim() ? local.code.trim().toUpperCase() : 'LOCAL';
  return { code, rate: numeric };
}

/**
 * Cost of one job's recorded usage.
 * @param {object} args
 * @param {string} args.model model key exactly as written in pricing.json
 * @param {object} [args.tokens] {inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens}
 * @param {string} [args.startedAt] ISO instant used to pick peak/off-peak
 * @param {object} [args.config] parsed pricing.json
 * @returns {{peak: boolean|null, usd: number|null, local: number|null}}
 */
export function computeCost({ model, tokens, startedAt, config = loadPricing() } = {}) {
  const peak = isPeak(startedAt, config);
  const rates = ratesFor(model, peak, config);
  const currency = localCurrency(config);
  if (peak === null || !rates) return { peak, usd: null, local: null };

  const input = count(tokens?.inputTokens);
  const output = count(tokens?.outputTokens);
  const cacheRead = count(tokens?.cacheReadTokens);
  const cacheWrite = count(tokens?.cacheWriteTokens);
  const usdRaw =
    (cacheRead * rates.cache_hit + (input + cacheWrite) * rates.input + output * rates.output) /
    1_000_000;

  return {
    peak,
    usd: round4(usdRaw),
    local: currency ? round4(usdRaw * currency.rate) : null,
  };
}

/** Ledger cells: peak is yes/no (or ''), costs are four-decimal text (or ''). */
export function ledgerCostFields(args) {
  const cost = computeCost(args);
  return {
    peak: cost.peak === null ? '' : cost.peak ? 'yes' : 'no',
    cost_local: format4(cost.local),
    cost_usd: format4(cost.usd),
  };
}

/** Tool payload shape: peak as yes/no (or null), numeric costs (or null). */
export function costPayload(args) {
  const config = args?.config || loadPricing();
  const cost = computeCost({ ...args, config });
  return {
    local: cost.local,
    usd: cost.usd,
    currency: localCurrency(config)?.code || null,
    peak: cost.peak === null ? null : cost.peak ? 'yes' : 'no',
  };
}

/**
 * Running estimate in the local currency. The step_end usage counters already
 * parsed from stdout.log are used when present; only when they are all zero but
 * tokens_so_far is positive does it fall back to counting the reported total as
 * cache-miss input.
 * @returns {number|null} rounded local amount, or null when it cannot be priced
 */
export function estimateRunningCostLocal({ model, usage, tokensSoFar, startedAt, config } = {}) {
  const keys = ['inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens'];
  const split = keys.reduce((sum, key) => sum + count(usage?.[key]), 0);
  let tokens = usage;
  if (split === 0 && count(tokensSoFar) > 0) tokens = { inputTokens: count(tokensSoFar) };
  return computeCost({ model, tokens, startedAt, config }).local;
}
