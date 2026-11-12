/**
 * Wakeel — role-system tests that spend no model tokens.
 *
 *   node test/test-roles.mjs
 *
 * Covers:
 *   A. the four English role templates, the Arabic aliases and their mandatory
 *      permission text,
 *   B. automatic <TRIALS_ROOT>/<job_id> folders and role categories,
 *   C. explicit cwd kept as-is (with the backup wording),
 *   D. the no-role path staying unchanged,
 *   E. the final DSH argv/env/task payload, captured by test-stub-dsh.mjs.
 *
 * Every job runs test-stub-dsh.mjs as its DSH entry point under %TEMP%; no real
 * DSH process is started.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const STUB = path.join(HERE, 'test-stub-dsh.mjs');

const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'wakeel-roles-'));
const JOBS = path.join(TMP_ROOT, 'jobs');
const TRIALS = path.join(TMP_ROOT, 'workspaces');
const HOME = path.join(TMP_ROOT, 'home');
const EXPLICIT = path.join(TMP_ROOT, 'explicit-cwd');
const DUMP = path.join(TMP_ROOT, 'stub-payload.json');
for (const dir of [JOBS, TRIALS, HOME, EXPLICIT]) fs.mkdirSync(dir, { recursive: true });

process.env.WAKEEL_HOME = HOME;
process.env.WAKEEL_JOBS_DIR = JOBS;
process.env.WAKEEL_TRIALS_ROOT = TRIALS;
process.env.WAKEEL_LEDGER = path.join(TMP_ROOT, 'ledger.csv');
process.env.WAKEEL_DSH_ENTRY = STUB;
process.env.DSH_TEST_DUMP = DUMP;
process.env.WAKEEL_NO_TOAST = '1';

const {
  ROLE_NAMES,
  ROLE_ALIASES,
  ROLE_CATEGORY,
  ROLE_PERMISSION_MODE,
  TRIALS_ROOT,
  buildDshArgs,
  buildDshEnv,
  canonicalRole,
  categoryForRole,
  composeRoleTask,
  isRoleName,
  permissionModeForRole,
  readRoleTemplate,
  renderRoleBlock,
  resolveTaskCwd,
  roleOverlayYaml,
  roleTemplatePath,
  writeRoleOverlay,
  yamlSingleQuote,
} = await import('../src/roles.mjs');
const { buildTaskText, HANDOFF_SUFFIX, resolveDshBin } = await import('../src/job-lib.mjs');
const { CATEGORIES, LEDGER_COLUMNS } = await import('../src/ledger.mjs');

const results = [];
const lines = [];
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function log(...args) {
  const line = `[${new Date().toISOString()}] ${args.join(' ')}`;
  lines.push(line);
  process.stdout.write(line + '\n');
}

function check(name, passed, detail) {
  results.push({ name, passed: Boolean(passed), detail: detail ?? null });
  log(`${passed ? 'PASS' : 'FAIL'}  ${name}${detail !== undefined && detail !== null ? ` — ${detail}` : ''}`);
}

function parse(result) {
  try {
    return JSON.parse(result?.content?.[0]?.text ?? '');
  } catch {
    return { raw: result?.content?.[0]?.text };
  }
}

function baseEnv() {
  const env = { ...process.env };
  delete env.DSH_WORKER_JOB_ID;
  delete env.DSH_WORKER_DEPTH;
  delete env.DSH_PERMISSION_MODE;
  return {
    ...env,
    WAKEEL_HOME: HOME,
    WAKEEL_DSH_ENTRY: STUB,
    WAKEEL_JOBS_DIR: JOBS,
    WAKEEL_LEDGER: path.join(TMP_ROOT, 'ledger.csv'),
    WAKEEL_NO_TOAST: '1',
    WAKEEL_TRIALS_ROOT: TRIALS,
    DSH_TEST_DUMP: DUMP,
  };
}

function readMeta(jobId) {
  return JSON.parse(fs.readFileSync(path.join(JOBS, jobId, 'meta.json'), 'utf8'));
}

function readTask(jobId) {
  return fs.readFileSync(path.join(JOBS, jobId, 'task.txt'), 'utf8');
}

function readDump() {
  return JSON.parse(fs.readFileSync(DUMP, 'utf8'));
}

async function waitDone(client, jobId, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    last = parse(await client.callTool({ name: 'dsh_status', arguments: { job_id: jobId } }));
    if (last.status && last.status !== 'running') return last;
    await sleep(100);
  }
  return last;
}

/** Every phrase the brief requires in every role template. */
const SHARED_PHRASES = [
  'Permission matrix',
  'Research and read files',
  'Create files',
  'Delete',
  'Always forbidden',
  'Windows Recycle Bin',
  'Microsoft.VisualBasic.FileIO.FileSystem',
  'RecycleOption.SendToRecycleBin',
  'Permanent deletion is always forbidden for everyone',
  'emptying the Recycle Bin',
  'logged in a file',
  'Researchers and Reviewers never delete',
  'PowerShell',
  'Installation and system/registry changes',
  'restore point',
  'Email, messaging, purchases, payments and password entry',
  'Any published or sent text',
  'Protected paths',
  'do not touch unless the brief names them',
  'key',
  'token',
  'password',
  '.ssh',
  'AppData',
  'ms-playwright',
];

/** Collapse line wrapping so a phrase split across lines still matches. */
const flat = (value) => String(value).replace(/\s+/g, ' ');

async function main() {
  /* ---------------------------------------------------------- A. templates */
  check('four canonical role names are exported in order', JSON.stringify(ROLE_NAMES) === JSON.stringify(['researcher', 'executor', 'developer', 'reviewer']), ROLE_NAMES.join(' | '));
  check(
    'Arabic aliases map to the canonical names',
    ROLE_ALIASES['باحث'] === 'researcher' &&
      ROLE_ALIASES['منفذ'] === 'executor' &&
      ROLE_ALIASES['مطور'] === 'developer' &&
      ROLE_ALIASES['مراجع'] === 'reviewer',
    JSON.stringify(ROLE_ALIASES),
  );
  for (const role of [...ROLE_NAMES, 'باحث', 'منفذ', 'مطور', 'مراجع']) {
    const file = roleTemplatePath(role);
    const text = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
    check(`template exists and is not empty: ${role}`, text.trim().length > 0, file);
    const missing = SHARED_PHRASES.filter((phrase) => !flat(text).includes(flat(phrase)));
    check(`template carries the mandatory permission text: ${role}`, missing.length === 0, missing.join(', ') || 'all phrases present');
  }
  for (const role of ['executor', 'developer']) {
    const text = flat(readRoleTemplate(role));
    check(`${role}: deletion is only to the Recycle Bin, logged with size and reason`, text.includes('SendToRecycleBin') && text.includes('logged in a file') && text.includes('size and reason'), null);
    check(`${role}: workspace-write note demands an explicit cwd covering both places`, text.includes('`workspace-write` allows writing inside the working directory only') && text.includes('explicit cwd') && text.includes('contains both locations'), null);
  }
  for (const role of ['researcher', 'reviewer']) {
    check(`${role}: no deletion at all`, flat(readRoleTemplate(role)).includes('you delete nothing'), null);
  }
  check('researcher documents DSH web_search and web_fetch', readRoleTemplate('researcher').includes('web_search') && readRoleTemplate('researcher').includes('web_fetch'), null);
  check('executor documents the backup-before-outside-write rule', readRoleTemplate('executor').includes('dated backup'), null);
  check('developer documents node --check', readRoleTemplate('developer').includes('node --check'), null);
  check('reviewer limits PowerShell to tests and checks', readRoleTemplate('reviewer').includes('tests and checks only'), null);

  check('role -> category map matches the spec', JSON.stringify(ROLE_CATEGORY) === JSON.stringify({ researcher: 'research', executor: 'files', developer: 'code', reviewer: 'review' }), JSON.stringify(ROLE_CATEGORY));
  check('role -> permission mode map matches the spec', JSON.stringify(ROLE_PERMISSION_MODE) === JSON.stringify({ researcher: 'read-only', executor: 'workspace-write', developer: 'workspace-write', reviewer: 'read-only' }), JSON.stringify(ROLE_PERMISSION_MODE));
  for (const role of ROLE_NAMES) check(`categoryForRole(${role})`, categoryForRole(role) === ROLE_CATEGORY[role], categoryForRole(role));
  for (const role of ROLE_NAMES) check(`permissionModeForRole(${role})`, permissionModeForRole(role) === ROLE_PERMISSION_MODE[role], permissionModeForRole(role));
  check(
    'Arabic role names resolve to the same category and mode',
    categoryForRole('باحث') === 'research' &&
      permissionModeForRole('منفذ') === 'workspace-write' &&
      canonicalRole('مراجع') === 'reviewer',
    null,
  );
  check('unknown role is rejected by isRoleName', isRoleName('manager') === false && isRoleName('') === false, null);
  check('ledger categories include review and the current column order', CATEGORIES.includes('review') && JSON.stringify(LEDGER_COLUMNS) === JSON.stringify([
    'job_id', 'date', 'category', 'status', 'minutes', 'input_tokens', 'output_tokens',
    'cache_read_tokens', 'cache_write_tokens', 'peak', 'cost_local', 'cost_usd',
    'tool_calls', 'model', 'review', 'rework_rounds', 'resumed_from',
  ]), `${CATEGORIES.length} categories, ${LEDGER_COLUMNS.length} columns`);

  /* ------------------------------------------------------- B. role block */
  const block = renderRoleBlock({
    role: 'باحث',
    jobId: 'job-roletest-aaaa',
    workDir: path.join(TRIALS, 'job-roletest-aaaa'),
    trialsRoot: TRIALS,
  });
  check('role block starts with the English role template heading', block.startsWith('# Role: Researcher'), block.slice(0, 30));
  check('role block substitutes every placeholder', !block.includes('{{'), (block.match(/\{\{[A-Z_]+\}\}/g) || []).join(', ') || 'none left');
  check('role block names the job id and work dir', block.includes('job-roletest-aaaa') && block.includes(path.join(TRIALS, 'job-roletest-aaaa')), null);
  check('auto-cwd rule says the folder was created automatically', block.includes('created automatically'), null);

  const explicitBlock = renderRoleBlock({
    role: 'developer',
    jobId: 'job-roletest-bbbb',
    workDir: EXPLICIT,
    trialsRoot: TRIALS,
    explicitCwd: true,
  });
  check('explicit-cwd rule keeps the exact backup wording', explicitBlock.includes('Writing outside the trials root') && explicitBlock.includes('after a backup'), null);

  const composed = composeRoleTask({
    role: 'researcher',
    userTask: 'Find the DeepSeek API price',
    jobId: 'job-roletest-cccc',
    workDir: path.join(TRIALS, 'job-roletest-cccc'),
    trialsRoot: TRIALS,
    template: readRoleTemplate('researcher'),
  });
  check('composed task puts the template first', composed.startsWith('# Role: Researcher'), composed.slice(0, 25));
  check('composed task carries the user task verbatim', composed.includes('Find the DeepSeek API price'), null);
  check('composed task ends with the seven-point handoff suffix', composed.trimEnd().endsWith(HANDOFF_SUFFIX.trim()), composed.slice(-60));

  /* ---------------------------------------------------- C. command payload */
  check('no-role argv is byte-identical to the previous release', JSON.stringify(buildDshArgs({ dshBin: 'dsh.js', profile: 'headless' })) === JSON.stringify(['dsh.js', '--profile', 'headless', '--json', '-']), null);
  const withOverlay = buildDshArgs({ dshBin: 'dsh.js', profile: 'headless', overlayPath: 'C:\\x\\role-overlay.yml' });
  check('role argv inserts --patch before --json', JSON.stringify(withOverlay) === JSON.stringify(['dsh.js', '--profile', 'headless', '--patch', 'C:\\x\\role-overlay.yml', '--json', '-']), withOverlay.join(' '));
  check('no-role env keeps the historical default', buildDshEnv({ baseEnv: {} }).DSH_PERMISSION_MODE === 'danger-full-access', buildDshEnv({ baseEnv: {} }).DSH_PERMISSION_MODE);
  check('role env pins the role mode', buildDshEnv({ baseEnv: { DSH_PERMISSION_MODE: 'danger-full-access' }, roleMode: 'read-only' }).DSH_PERMISSION_MODE === 'read-only', null);

  const overlayText = roleOverlayYaml({ mode: 'read-only', workspaceRoot: TRIALS, role: 'researcher' });
  check('overlay sets the sandbox mode and the matching preset', overlayText.includes('mode: read-only') && overlayText.includes('defaultPreset: read-only'), null);
  check('overlay disables approval prompts for headless', overlayText.includes('policy: never'), null);
  check('overlay quotes the workspace root as YAML', overlayText.includes(`workspaceRoot: ${yamlSingleQuote(TRIALS)}`), yamlSingleQuote(TRIALS));
  check('overlay refuses a relative workspace root', (() => { try { roleOverlayYaml({ mode: 'read-only', workspaceRoot: 'relative' }); return false; } catch { return true; } })(), null);

  /* -------------------------------------------- D. resolveTaskCwd (pure) */
  const autoCwd = resolveTaskCwd({ role: 'researcher', jobId: 'job-x', trialsRoot: TRIALS, defaultCwd: HOME });
  check('role without cwd resolves under trials', autoCwd.cwd === path.join(TRIALS, 'job-x') && autoCwd.explicit === false && autoCwd.trialDir === autoCwd.cwd, autoCwd.cwd);
  const explicitCwd = resolveTaskCwd({ role: 'developer', givenCwd: EXPLICIT, jobId: 'job-y', trialsRoot: TRIALS, defaultCwd: HOME });
  check('role with explicit cwd keeps it and creates no trial dir', explicitCwd.cwd === EXPLICIT && explicitCwd.explicit === true && explicitCwd.trialDir === null, explicitCwd.cwd);
  const plainCwd = resolveTaskCwd({ role: null, givenCwd: '', jobId: 'job-z', trialsRoot: TRIALS, defaultCwd: HOME });
  check('no role keeps the configured default cwd', plainCwd.cwd === HOME && plainCwd.trialDir === null, plainCwd.cwd);
  check('TRIALS_ROOT resolves from WAKEEL_TRIALS_ROOT', TRIALS_ROOT === TRIALS, TRIALS_ROOT);
  check('the DSH entry resolves from WAKEEL_DSH_ENTRY', resolveDshBin() === STUB, resolveDshBin());

  /* ------------------------------------------------- E. MCP integration */
  const { connectInProcess } = await import('./test-harness.mjs');
  const { client } = await connectInProcess({ name: 'wakeel-role-tests' });

  const tools = await client.listTools();
  const startTool = tools.tools.find((tool) => tool.name === 'dsh_start');
  check(
    'dsh_start exposes canonical and Arabic role names',
    ['researcher', 'executor', 'developer', 'reviewer', 'باحث', 'منفذ', 'مطور', 'مراجع'].every((name) =>
      startTool?.inputSchema?.properties?.role?.enum?.includes(name),
    ),
    JSON.stringify(startTool?.inputSchema?.properties?.role?.enum),
  );
  check('dsh_start category enum includes review', startTool?.inputSchema?.properties?.category?.enum?.includes('review') === true, JSON.stringify(startTool?.inputSchema?.properties?.category?.enum));

  const invalid = parse(await client.callTool({ name: 'dsh_start', arguments: { task: 'x', role: 'manager' } }));
  check('invalid role is refused before any job starts', invalid.error?.includes('invalid role') === true, invalid.error);

  const stubTask = 'Run the role test. STUB_TOOL_MS=80 STUB_HOLD_MS=120 STUB_FINAL=ROLE-DONE';

  // Arabic alias: automatic folder + automatic category.
  const researcher = parse(await client.callTool({ name: 'dsh_start', arguments: { task: stubTask, role: 'باحث' } }));
  check(
    'Arabic role alias is canonicalised on the response',
    researcher.role === 'researcher' && researcher.category === 'research' && researcher.category_source === 'role',
    `${researcher.role}/${researcher.category}`,
  );
  const researcherJob = researcher.job_id;
  check('researcher start reports the automatic trial dir', researcher.trial_dir === path.join(TRIALS, researcherJob) && fs.existsSync(researcher.trial_dir), researcher.trial_dir);
  const researcherStatus = await waitDone(client, researcherJob);
  check('researcher stub job finished', researcherStatus.status === 'done', researcherStatus.status);
  const researcherMeta = readMeta(researcherJob);
  check('researcher meta: category comes from the role', researcherMeta.category === 'research' && researcherMeta.category_source === 'role', researcherMeta.category);
  check('researcher meta: cwd is the automatic trial dir', researcherMeta.task_cwd === path.join(TRIALS, researcherJob), researcherMeta.task_cwd);
  check('researcher meta: sandbox mode is read-only', researcherMeta.permission_mode === 'read-only' && researcherMeta.role === 'researcher', researcherMeta.permission_mode);
  const researcherTask = readTask(researcherJob);
  check('researcher task.txt starts with the role template', researcherTask.startsWith('# Role: Researcher'), researcherTask.slice(0, 20));
  check('researcher task.txt names its trial dir', researcherTask.includes(path.join(TRIALS, researcherJob)), null);
  const researcherDump = readDump();
  check('payload: child cwd is the trial dir', researcherDump.cwd === path.join(TRIALS, researcherJob), researcherDump.cwd);
  check('payload: child env is read-only', researcherDump.permission_mode === 'read-only', researcherDump.permission_mode);
  check('payload: child argv carries --patch and the overlay', JSON.stringify(researcherDump.argv) === JSON.stringify(['--profile', 'headless', '--patch', path.join(JOBS, researcherJob, 'role-overlay.yml'), '--json', '-']), researcherDump.argv.join(' '));
  check('payload: stdin task starts with the role template', researcherDump.task_text.startsWith('# Role: Researcher'), researcherDump.task_text.slice(0, 20));
  const researcherOverlay = fs.readFileSync(path.join(JOBS, researcherJob, 'role-overlay.yml'), 'utf8');
  check('payload: overlay file is read-only and rooted at the trial dir', researcherOverlay.includes('mode: read-only') && researcherOverlay.includes(`workspaceRoot: ${yamlSingleQuote(path.join(TRIALS, researcherJob))}`), null);

  // Explicit cwd + explicit category override.
  const developer = parse(await client.callTool({ name: 'dsh_start', arguments: { task: stubTask, role: 'developer', cwd: EXPLICIT, category: 'code' } }));
  const developerStatus = await waitDone(client, developer.job_id);
  check('explicit-cwd role job finished', developerStatus.status === 'done', developerStatus.status);
  const developerMeta = readMeta(developer.job_id);
  check('explicit cwd is kept as the job cwd', developerMeta.task_cwd === EXPLICIT && developerMeta.trial_dir === undefined, developerMeta.task_cwd);
  check('explicit category wins over the role category', developerMeta.category === 'code' && developerMeta.category_source === 'explicit', `${developerMeta.category}/${developerMeta.category_source}`);
  check('developer sandbox mode is workspace-write', developerMeta.permission_mode === 'workspace-write', developerMeta.permission_mode);
  check('explicit-cwd template carries the backup rule', readTask(developer.job_id).includes('after a backup'), null);

  // No role: historical behaviour must be untouched.
  const plainTask = 'A job without a role. STUB_TOOL_MS=80 STUB_HOLD_MS=120 STUB_FINAL=PLAIN-DONE';
  const plain = parse(await client.callTool({ name: 'dsh_start', arguments: { task: plainTask } }));
  check(
    'no-role response keeps the historical keys only',
    JSON.stringify(Object.keys(plain).sort()) === JSON.stringify(['cwd', 'job_dir', 'job_id', 'status', 'timeout_min', 'title']),
    Object.keys(plain).sort().join(','),
  );
  check('no-role response has no role fields', plain.role === undefined && plain.permission_mode === undefined && plain.category === undefined && plain.trial_dir === undefined, null);
  const plainStatus = await waitDone(client, plain.job_id);
  check('no-role stub job finished', plainStatus.status === 'done', plainStatus.status);
  const plainMeta = readMeta(plain.job_id);
  check('no-role meta: default category and default cwd', plainMeta.category === 'other' && plainMeta.task_cwd === HOME, `${plainMeta.category}/${plainMeta.task_cwd}`);
  check('no-role meta: no role or permission fields', plainMeta.role === undefined && plainMeta.permission_mode === undefined && plainMeta.role_overlay_path === undefined, null);
  check('no-role task.txt is exactly buildTaskText(task)', readTask(plain.job_id) === buildTaskText(plainTask), null);
  check('no-role task.txt does not begin with a role template', !readTask(plain.job_id).startsWith('# Role:'), readTask(plain.job_id).slice(0, 20));
  const plainDump = readDump();
  check('no-role payload argv has no --patch', JSON.stringify(plainDump.argv) === JSON.stringify(['--profile', 'headless', '--json', '-']), plainDump.argv.join(' '));
  check('no-role payload env keeps full-access default', plainDump.permission_mode === 'danger-full-access', plainDump.permission_mode);
  check('no-role payload stdin is the plain task + suffix', plainDump.task_text === buildTaskText(plainTask), null);

  const reviewer = parse(await client.callTool({ name: 'dsh_start', arguments: { task: stubTask, role: 'reviewer' } }));
  check('reviewer auto-category is review', reviewer.category === 'review', reviewer.category);
  await waitDone(client, reviewer.job_id);

  await client.close();

  const failed = results.filter((result) => !result.passed);
  log(`SUMMARY passed=${results.length - failed.length}/${results.length} tmp=${TMP_ROOT}`);
  process.exitCode = failed.length === 0 ? 0 : 1;
}

main()
  .catch((error) => {
    console.error('FATAL', error);
    process.exitCode = 1;
  })
  .finally(() => {
    try {
      fs.rmSync(TMP_ROOT, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    } catch {
      /* ignore */
    }
  });
