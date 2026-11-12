#!/usr/bin/env node
/**
 * Wakeel — privacy scan for the public repository.
 *
 *   node tools/privacy-scan.mjs [--root <dir>]
 *
 * Fails (exit 1) when a tracked text file contains machine-specific paths,
 * personal identifiers, provider keys or Telegram/Drive identifiers. The scan
 * skips preparation reports, runtime data and ignored build artifacts, which are
 * not part of the public package.
 *
 * The scanner excludes itself because its own rule table necessarily contains
 * the strings it looks for.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SELF = path.resolve(fileURLToPath(import.meta.url));
const DEFAULT_ROOT = path.resolve(path.dirname(SELF), '..');

const SKIP_DIRS = new Set(['.git', 'node_modules', '.npm-cache', 'jobs', 'workspaces', '.wakeel']);
const SKIP_FILES = new Set(['PREPARE-REPORT.md', 'التقرير.md', 'settings.json', 'package-lock.json']);
const TEXT_EXTENSIONS = new Set([
  '.md',
  '.mjs',
  '.js',
  '.cjs',
  '.json',
  '.ps1',
  '.vbs',
  '.yml',
  '.yaml',
  '.txt',
  '.example',
  '.gitignore',
]);

const RULES = [
  { name: 'personal Windows profile path', pattern: /C:\\Users\\[A-Za-z0-9._-]+/gi },
  { name: 'device name', pattern: /DESKTOP-[A-Z0-9]{7,}/gi },
  { name: 'personal email provider', pattern: /@(?:hotmail|gmail)\.[a-z]+/gi },
  { name: 'Saudi phone number', pattern: /(?:\+966|00966|0)5\d{8}\b/g },
  { name: 'API key prefix', pattern: /\bsk-[A-Za-z0-9_-]{8,}/g },
  { name: 'inline token assignment', pattern: /\b(?:access_|refresh_|api_)?token\s*=\s*[^\s"'&]+/gi },
  { name: 'long hex string', pattern: /\b[A-Fa-f0-9]{32,}\b/g },
  { name: 'long base64-like string', pattern: /[A-Za-z0-9+/]{48,}={0,2}/g },
  { name: 'Google Drive link', pattern: /(?:docs|drive)\.google\.com/gi },
  { name: 'Google Drive file id', pattern: /\/file\/d\/[A-Za-z0-9_-]{20,}/g },
  { name: 'Telegram channel id', pattern: /\b-100\d{8,}\b/g },
  { name: 'Telegram bot token', pattern: /\b\d{8,10}:[A-Za-z0-9_-]{30,}\b/g },
];

function parseRoot() {
  const index = process.argv.indexOf('--root');
  if (index !== -1 && process.argv[index + 1]) return path.resolve(process.argv[index + 1]);
  return DEFAULT_ROOT;
}

function shouldSkipFile(file) {
  const base = path.basename(file);
  if (path.resolve(file) === SELF) return true;
  if (SKIP_FILES.has(base)) return true;
  if (base.endsWith('.log')) return true;
  if (/^ledger.*\.csv$/i.test(base)) return true;
  if (base === '.gitignore') return false;
  return !TEXT_EXTENSIONS.has(path.extname(base).toLowerCase());
}

function* walk(dir) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue;
      yield* walk(full);
    } else if (entry.isFile() && !shouldSkipFile(full)) {
      yield full;
    }
  }
}

const root = parseRoot();
const findings = [];
let scanned = 0;
let bytes = 0;

for (const file of walk(root)) {
  let text;
  try {
    const stat = fs.statSync(file);
    if (stat.size > 2 * 1024 * 1024) continue;
    const raw = fs.readFileSync(file);
    if (raw.includes(0)) continue;
    text = raw.toString('utf8');
  } catch {
    continue;
  }
  scanned += 1;
  bytes += Buffer.byteLength(text, 'utf8');
  const lines = text.split(/\r?\n/);
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    for (const rule of RULES) {
      rule.pattern.lastIndex = 0;
      const match = rule.pattern.exec(line);
      if (!match) continue;
      findings.push({
        file: path.relative(root, file).replaceAll('\\', '/'),
        line: index + 1,
        rule: rule.name,
        snippet: line.trim().slice(0, 160),
      });
    }
  }
}

if (findings.length === 0) {
  console.log(`PRIVACY SCAN PASSED — ${scanned} files, ${(bytes / 1024).toFixed(1)} KiB scanned, 0 findings`);
  console.log(`root: ${root}`);
  process.exit(0);
}

console.error(`PRIVACY SCAN FAILED — ${findings.length} finding(s) in ${scanned} files`);
for (const finding of findings) {
  console.error(`${finding.file}:${finding.line} [${finding.rule}] ${finding.snippet}`);
}
process.exit(1);
