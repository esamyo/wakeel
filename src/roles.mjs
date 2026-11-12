/**
 * Wakeel — role system (v1.5.0).
 *
 * A role is an optional `dsh_start` argument. When present it:
 *   1. prepends a role template from ./roles/<role>.md to the task text,
 *   2. defaults the working directory to <TRIALS_ROOT>/<job_id>,
 *   3. defaults the ledger category to the role's category,
 *   4. writes a per-job `--patch` overlay that pins the DSH sandbox mode:
 *        researcher / reviewer  -> read-only
 *        executor / developer   -> workspace-write (root = the job cwd)
 *
 * Canonical role names are English. The four Arabic names (باحث، منفذ، مطور،
 * مراجع) remain accepted aliases, as do Arabic template file names.
 *
 * Everything here is pure except `writeRoleOverlay`, so test-roles.mjs can
 * assert the final command payload without spending a single model token.
 */
import fs from 'node:fs';
import path from 'node:path';
import { ROLES_DIR, TRIALS_ROOT, DEFAULT_CWD } from './config.mjs';
import { buildTaskText } from './job-lib.mjs';

export { TRIALS_ROOT };

/** Canonical role names, in product order. */
export const ROLE_NAMES = ['researcher', 'executor', 'developer', 'reviewer'];

/** English and Arabic role names -> canonical English name. */
export const ROLE_ALIASES = Object.freeze({
  researcher: 'researcher',
  executor: 'executor',
  developer: 'developer',
  reviewer: 'reviewer',
  باحث: 'researcher',
  منفذ: 'executor',
  مطور: 'developer',
  مراجع: 'reviewer',
});

/** Values accepted by the dsh_start `role` schema. */
export const ROLE_ENUM = Object.freeze(Object.keys(ROLE_ALIASES));

/** Role -> ledger category. */
export const ROLE_CATEGORY = Object.freeze({
  researcher: 'research',
  executor: 'files',
  developer: 'code',
  reviewer: 'review',
});

/**
 * Role -> DSH sandbox mode. These are the exact values accepted by
 * `@deepseek-ai/dsh-sandbox-policy` (SANDBOX_MODES).
 */
export const ROLE_PERMISSION_MODE = Object.freeze({
  researcher: 'read-only',
  executor: 'workspace-write',
  developer: 'workspace-write',
  reviewer: 'read-only',
});

/** Role -> template file name inside ./roles. */
export const ROLE_TEMPLATE_FILE = Object.freeze({
  researcher: 'researcher.md',
  executor: 'executor.md',
  developer: 'developer.md',
  reviewer: 'reviewer.md',
  باحث: 'باحث.md',
  منفذ: 'منفذ.md',
  مطور: 'مطور.md',
  مراجع: 'مراجع.md',
});

/** @returns {string|null} the canonical role name, or null when unknown. */
export function canonicalRole(value) {
  if (typeof value !== 'string') return null;
  const key = value.trim();
  return ROLE_ALIASES[key] || null;
}

/** @returns {boolean} whether `value` is one of the supported roles. */
export function isRoleName(value) {
  return canonicalRole(value) !== null;
}

/** @returns {string|null} the ledger category implied by a role. */
export function categoryForRole(role) {
  const canonical = canonicalRole(role);
  return canonical ? ROLE_CATEGORY[canonical] : null;
}

/** @returns {string|null} the sandbox mode implied by a role. */
export function permissionModeForRole(role) {
  const canonical = canonicalRole(role);
  return canonical ? ROLE_PERMISSION_MODE[canonical] : null;
}

/** Absolute path of one role template. */
export function roleTemplatePath(role) {
  const file = ROLE_TEMPLATE_FILE[typeof role === 'string' ? role.trim() : ''];
  if (!file) throw new Error(`unknown role: ${String(role)}`);
  return path.join(ROLES_DIR, file);
}

/**
 * Read and validate one role template.
 * @returns {string} template text (never empty)
 */
export function readRoleTemplate(role) {
  const file = roleTemplatePath(role);
  const text = fs.readFileSync(file, 'utf8');
  if (!text.trim()) throw new Error(`role template is empty: ${file}`);
  return text;
}

/** Quote a path for a single-quoted YAML scalar (backslashes stay literal). */
export function yamlSingleQuote(value) {
  return `'${String(value).replace(/'/g, "''")}'`;
}

/**
 * The sentence that replaces {{CWD_RULE}}. Kept as a pure function so the
 * explicit-cwd wording is testable verbatim.
 */
export function cwdRule({ workDir, trialsRoot = TRIALS_ROOT, explicitCwd = false }) {
  if (explicitCwd) {
    return (
      `Explicit cwd: \`${workDir}\`. Writing outside the trials root \`${trialsRoot}\` ` +
      'is allowed only in the path named in the brief, and only after a backup.'
    );
  }
  return (
    `Working directory for this job: \`${workDir}\`. It was created automatically under ` +
    `\`${trialsRoot}\` because no cwd was passed. Write every output and your final report ` +
    'inside it, and do not write outside it.'
  );
}

/**
 * Render the role block that is prepended to the task.
 * @param {object} input
 * @param {string} input.role canonical or Arabic role name
 * @param {string} [input.template] pre-read template (tests)
 * @param {string} input.jobId
 * @param {string} input.workDir
 * @param {string} [input.trialsRoot]
 * @param {boolean} [input.explicitCwd]
 * @returns {string} rendered template ending with a newline
 */
export function renderRoleBlock({
  role,
  template,
  jobId,
  workDir,
  trialsRoot = TRIALS_ROOT,
  explicitCwd = false,
}) {
  const canonical = canonicalRole(role);
  if (!canonical) throw new Error(`unknown role: ${String(role)}`);
  if (!jobId) throw new Error('jobId is required for a role block');
  if (!workDir) throw new Error('workDir is required for a role block');
  const source = template === undefined ? readRoleTemplate(role) : String(template);
  const rule = cwdRule({ workDir, trialsRoot, explicitCwd });
  const filled = source
    .replaceAll('{{JOB_ID}}', String(jobId))
    .replaceAll('{{WORK_DIR}}', String(workDir))
    .replaceAll('{{TRIALS_ROOT}}', String(trialsRoot))
    .replaceAll('{{CWD_RULE}}', rule)
    .replaceAll('{{PERMISSION_MODE}}', permissionModeForRole(canonical));
  return filled.endsWith('\n') ? filled : `${filled}\n`;
}

/**
 * Build the exact stdin text for a role job: the role template first, then the
 * user's task, then the mandatory seven-point handoff suffix.
 * @returns {string}
 */
export function composeRoleTask({ role, userTask, jobId, workDir, trialsRoot, explicitCwd, template }) {
  const block = renderRoleBlock({ role, template, jobId, workDir, trialsRoot, explicitCwd });
  const task = buildTaskText(userTask);
  return `${block}\n---\n\n## Brief\n\n${task}\n`;
}

/**
 * YAML patch overlay that pins the sandbox mode and approval policy for one
 * job without touching the user's profile. The `permission` row is replaced
 * because a profile's `defaultPreset: danger-full-access` would otherwise seed
 * every fresh session with full access.
 *
 * @param {object} input
 * @param {'read-only'|'workspace-write'|'danger-full-access'} input.mode
 * @param {string} input.workspaceRoot absolute job cwd
 * @param {string} [input.role] only for the comment header
 * @returns {string}
 */
export function roleOverlayYaml({ mode, workspaceRoot, role }) {
  const modes = ['read-only', 'workspace-write', 'danger-full-access'];
  if (!modes.includes(mode)) throw new Error(`invalid sandbox mode: ${String(mode)}`);
  if (!path.isAbsolute(workspaceRoot)) throw new Error('workspaceRoot must be absolute');
  const presets = modes
    .map(
      (name) =>
        `      ${name}:\n` +
        `        sandbox: ${name}\n` +
        `        approval: never\n`,
    )
    .join('');
  return [
    `# Wakeel role overlay${role ? ` — ${role}` : ''}`,
    '# Generated per job. Overrides the profile sandbox mode without editing it.',
    '# Applied after the profile layer, so it wins for this process only.',
    '- id: sandbox-policy',
    '  name: "@deepseek-ai/dsh-sandbox-policy"',
    '  inject:',
    '    - headlessStartup',
    '  config:',
    `    mode: ${mode}`,
    `    workspaceRoot: ${yamlSingleQuote(workspaceRoot)}`,
    '    additionalWritableRoots: []',
    '- id: approval',
    '  name: "@deepseek-ai/dsh-user-approval"',
    '  config:',
    '    policy: never',
    '- id: permission',
    '  name: "@deepseek-ai/dsh-permission-presets"',
    '  config:',
    `    defaultPreset: ${mode}`,
    '    presets:',
    presets.trimEnd(),
    '',
  ].join('\n');
}

/**
 * Write the overlay into the job folder and return its absolute path.
 * @returns {string}
 */
export function writeRoleOverlay({ jobDir, mode, workspaceRoot, role }) {
  const file = path.join(jobDir, 'role-overlay.yml');
  fs.writeFileSync(file, roleOverlayYaml({ mode, workspaceRoot, role }), 'utf8');
  return file;
}

/**
 * The final `dsh` argv for one job. Kept here so the no-role path stays
 * byte-identical to earlier releases and can be asserted by tests.
 *
 * An optional `sessionId` continues the original conversation on resume
 * instead of replaying the whole task text.
 * @param {object} input
 * @param {string} input.dshBin
 * @param {string} input.profile
 * @param {string|null} [input.overlayPath]
 * @param {string|null} [input.sessionId]
 * @returns {string[]}
 */
export function buildDshArgs({ dshBin, profile, overlayPath = null, sessionId = null }) {
  const args = [dshBin, '--profile', profile];
  if (overlayPath) args.push('--patch', overlayPath);
  if (sessionId) args.push('--session-id', String(sessionId));
  args.push('--json', '-');
  return args;
}

/**
 * Environment for the DSH child. A role job pins DSH_PERMISSION_MODE to its
 * role mode; the no-role path keeps the historical default.
 * @returns {NodeJS.ProcessEnv}
 */
export function buildDshEnv({ baseEnv, roleMode = null }) {
  return {
    ...baseEnv,
    DSH_PERMISSION_MODE: roleMode || baseEnv.DSH_PERMISSION_MODE || 'danger-full-access',
  };
}

/** Resolve the working directory for a start request (pure). */
export function resolveTaskCwd({ role, givenCwd, jobId, trialsRoot = TRIALS_ROOT, defaultCwd = DEFAULT_CWD }) {
  const trimmed = typeof givenCwd === 'string' ? givenCwd.trim() : '';
  if (role) {
    if (trimmed) return { cwd: trimmed, explicit: true, trialDir: null };
    return { cwd: path.join(trialsRoot, jobId), explicit: false, trialDir: path.join(trialsRoot, jobId) };
  }
  return { cwd: trimmed || defaultCwd, explicit: Boolean(trimmed), trialDir: null };
}
