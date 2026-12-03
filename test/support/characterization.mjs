// Behavior-pinning harness for the src/cli.mjs and src/mcp-server.mjs split.
//
// Every case runs the real CLI entry (`node src/cli.mjs ...`) offline, from a
// throw-away copy of the repository, with a PATH that contains only `node`, so
// no real browser, `agent-browser`, `gh`, `ps` or network access is reachable.
// Stdout/stderr are normalized (paths, timestamps, pids) and reduced to a
// digest, so a golden record can be compared before and after a refactor.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
export const FIXTURE_DIR = path.join(REPO_ROOT, 'test', 'fixtures', 'characterization');
const COPY_EXCLUDES = new Set(['.git', 'worktree', 'worktrees', 'node_modules', 'runs', 'profiles', 'test']);
const CASE_TIMEOUT_MS = 60000;
const DOCTOR_ARCH_CASES = new Set([
  'bare:lightpanda-doctor', 'bare:playwright-doctor', 'bare:selenium-doctor',
  'mcp:sba_lightpanda_doctor', 'mcp:sba_playwright_doctor', 'mcp:sba_selenium_doctor'
]);
const LIGHTPANDA_MAC_BINARY_ARCH = new Map([['arm64', 'aarch64'], ['x64', 'x86_64']]);

const MCP_INITIALIZE = {
  jsonrpc: '2.0',
  id: 1,
  method: 'initialize',
  params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'characterization', version: '0' } }
};

// A case is either explicit CLI `steps`, or an MCP tool call replayed through `mcp-stdio`.
export function caseSteps(testCase) {
  if (!testCase.mcpTool) return testCase.steps;
  const request = { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: testCase.mcpTool, arguments: testCase.mcpArguments || {} } };
  return [{ argv: ['mcp-stdio'], stdin: `${JSON.stringify(MCP_INITIALIZE)}\n${JSON.stringify(request)}\n` }];
}

export function sha256(text) {
  return crypto.createHash('sha256').update(text).digest('hex');
}

export function loadFixture(name) {
  return JSON.parse(fs.readFileSync(path.join(FIXTURE_DIR, name), 'utf8'));
}

// A scratch area holding a `node`-only bin dir, an empty HOME and the repo copy template.
export function createScratch(repoRoot = REPO_ROOT) {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sba-char-')));
  const bin = path.join(base, 'bin');
  fs.mkdirSync(bin);
  const node = path.join(bin, 'node');
  if (process.platform === 'darwin') {
    // Keep the doctor version query at the recorded value. Other invocations use the test runtime.
    const executable = "'" + process.execPath.replaceAll("'", "'\\''") + "'";
    fs.writeFileSync(node, [
      '#!/bin/sh',
      'if [ "$#" -eq 1 ] && [ "$1" = "--version" ]; then',
      '  printf "%s\\n" v24.22.2',
      'else',
      `  exec ${executable} "$@"`,
      'fi',
      ''
    ].join('\n'), { mode: 0o755 });
  } else {
    fs.symlinkSync(process.execPath, node);
  }
  fs.mkdirSync(path.join(base, 'home'));
  const template = path.join(base, 'template');
  fs.cpSync(repoRoot, template, {
    recursive: true,
    filter: (source) => !COPY_EXCLUDES.has(path.basename(source)) || path.dirname(source) !== repoRoot
  });
  const sandboxProfile = path.join(base, 'sandbox.sb');
  fs.writeFileSync(sandboxProfile, [
    '(version 1)',
    '(allow default)',
    '(deny network*)',
    '(deny file-write*)',
    `(allow file-write* (subpath "${base}") (subpath "/dev") (subpath "/private/var/folders"))`,
    '(deny file-read* (subpath "/Applications") (subpath "/System/Applications"))',
    '(deny process-exec* (literal "/usr/bin/open") (literal "/usr/bin/osascript") (literal "/bin/launchctl") (literal "/usr/bin/pgrep") (subpath "/Applications") (subpath "/System/Applications"))',
    '(deny signal (target others))',
    ''
  ].join('\n'));
  return { base, bin, template, sandboxProfile, repoRoot, counter: 0 };
}

export function destroyScratch(scratch) {
  fs.rmSync(scratch.base, { recursive: true, force: true });
}

export function normalize(text, replacements) {
  let out = text;
  for (const [from, to] of replacements) out = out.split(from).join(to);
  return out
    .replace(/\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)?/g, '<TS>')
    .replace(/\b1[0-9]{12}\b/g, '<MS>')
    .replace(/(\\*"(?:pid|ppid|uid|durationMs|elapsedMs|elapsed_ms|duration_ms)\\*": ?)\d+/g, '$1<N>')
    .replace(/\b(pid|ppid|elapsed_ms|duration_ms)(=|: ?)\d+/g, '$1$2<N>');
}

export function normalizeCaseStdout(text, caseId, argv, uid = process.getuid?.(), arch = process.arch) {
  if (DOCTOR_ARCH_CASES.has(caseId) && LIGHTPANDA_MAC_BINARY_ARCH.has(arch)) {
    // Keep a missing or incorrect architecture visible to the golden comparison.
    // MCP returns both a pretty-printed JSON string and compact structured content.
    const isMcp = caseId.startsWith('mcp:');
    const encode = (value) => isMcp ? JSON.stringify(value).slice(1, -1) : value;
    const reportHeader = '\n  "platform": "darwin",\n  "arch": ';
    const field = encode(`${reportHeader}"${arch}",\n`);
    const compactHeader = '"platform":"darwin","arch":';
    const compactField = `${compactHeader}"${arch}",`;
    if (!text.includes(field) || (isMcp && !text.includes(compactField))) return text;
    let report = text.replace(field, encode(`${reportHeader}"<ARCH>",\n`));
    if (isMcp) report = report.replace(compactField, `${compactHeader}"<ARCH>",`);
    if (caseId !== 'bare:lightpanda-doctor' && caseId !== 'mcp:sba_lightpanda_doctor') return report;
    const nightlyRelease = 'https://github.com/lightpanda-io/browser/releases/download/nightly/';
    const binaryArch = LIGHTPANDA_MAC_BINARY_ARCH.get(arch);
    return report.replaceAll(`${nightlyRelease}lightpanda-${binaryArch}-macos`,
      `${nightlyRelease}lightpanda-<BINARY_ARCH>-macos`);
  }
  if ((caseId === 'bare:chrome-mcp-autostart-plan' || caseId === 'mcp:sba_chrome_mcp_autostart_plan')
      && Number.isInteger(uid)) {
    return text.replace(/(^|[\s"'\\])gui\/([0-9]+)(?=$|[\s"'\\/])/g,
      (token, delimiter, domainUid) => domainUid === String(uid) ? `${delimiter}gui/<UID>` : token);
  }
  if ((caseId === 'probe:agent-proof-closeout-status' || caseId === 'probe:completion-proof-bundle-status')
      && caseId === `probe:${argv[0]}` && argv[1] === '--format' && argv[2] === 'compact') {
    return text.replace(/^age_seconds: (0|[1-9][0-9]*)$/gm,
      (line, seconds) => Number.isSafeInteger(Number(seconds)) ? 'age_seconds: <AGE>' : line);
  }
  return text;
}

function spawnStep(scratch, workDir, step, useSandbox) {
  return new Promise((resolve) => {
    const env = {
      PATH: scratch.bin,
      HOME: path.join(scratch.base, 'home'),
      TMPDIR: `${scratch.base}/`,
      LANG: 'C',
      NO_COLOR: '1',
      TZ: 'UTC'
    };
    const command = useSandbox ? '/usr/bin/sandbox-exec' : process.execPath;
    const args = [...(useSandbox ? ['-f', scratch.sandboxProfile, process.execPath] : []), path.join(workDir, step.script || 'src/cli.mjs'), ...step.argv];
    const child = spawn(command, args, { cwd: workDir, env, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, step.timeoutMs || CASE_TIMEOUT_MS);
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.stdin.on('error', () => {});
    child.stdin.end(step.stdin || '');
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal, timedOut, stdout, stderr });
    });
  });
}

// Run one case (a sequence of CLI invocations sharing one working copy) and
// return a JSON-serializable digest record.
export async function runCase(scratch, testCase, { sandbox = false } = {}) {
  scratch.counter += 1;
  const workDir = path.join(scratch.base, `case-${scratch.counter}`);
  fs.cpSync(scratch.template, workDir, { recursive: true });
  const replacements = [[workDir, '<ROOT>'], [scratch.repoRoot, '<ORIG>'], [scratch.base, '<TMP>'], [os.homedir(), '<HOME>']]
    .sort((a, b) => b[0].length - a[0].length);
  const steps = [];
  for (const step of caseSteps(testCase)) {
    const result = await spawnStep(scratch, workDir, step, sandbox);
    let observed = result.stdout;
    if (step.plistProgramArguments && result.code === 0) {
      const plistPath = path.join(workDir, step.plistProgramArguments);
      const programArguments = JSON.parse(execFileSync('/usr/bin/plutil', [
        '-extract', 'ProgramArguments', 'json', '-o', '-', plistPath
      ], { encoding: 'utf8' }));
      if (programArguments[0] === process.execPath) programArguments[0] = '<NODE>';
      observed = `${JSON.stringify(programArguments)}\n`;
    }
    const stdout = normalizeCaseStdout(normalize(observed, replacements), testCase.id, step.argv);
    const stderr = normalize(result.stderr, replacements);
    steps.push({
      argv: [step.script, ...step.argv].filter(Boolean).join(' ').slice(0, 80),
      exit: result.timedOut ? 'timeout' : result.code,
      stdoutBytes: Buffer.byteLength(stdout),
      stdoutSha256: sha256(stdout),
      stderrBytes: Buffer.byteLength(stderr),
      stderrSha256: sha256(stderr),
      _stdout: stdout,
      _stderr: stderr
    });
  }
  fs.rmSync(workDir, { recursive: true, force: true });
  return steps;
}

export function stripRaw(steps) {
  return steps.map(({ _stdout, _stderr, ...rest }) => rest);
}

export async function runPool(items, limit, worker) {
  const results = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const index = next;
      next += 1;
      results[index] = await worker(items[index], index);
    }
  }));
  return results;
}

// Export surface of an ES module: name, kind and, for functions, length and a
// hash of the source text. Classes and plain values are hashed structurally.
export async function exportSurface(file, repoRoot = REPO_ROOT) {
  const moduleUrl = pathToFileURL(file);
  const namespace = await import(moduleUrl.href);
  const isPolicyModule = moduleUrl.href === pathToFileURL(path.join(repoRoot, 'src', 'policy.mjs')).href;
  const repoUrl = pathToFileURL(`${path.resolve(repoRoot)}${path.sep}`).href;
  const surface = {};
  for (const name of Object.keys(namespace).sort()) {
    const value = namespace[name];
    if (typeof value === 'function') {
      const source = Function.prototype.toString.call(value);
      surface[name] = {
        kind: /^class\s/.test(source) ? 'class' : 'function',
        length: value.length,
        // Function.prototype.toString preserves the checkout's line endings.
        sourceSha256: sha256(source.replaceAll('\r\n', '\n'))
      };
    } else {
      // Keep the policy URL's destination and URL suffixes while dropping the checkout path.
      const isRepoPolicyUrl = isPolicyModule && name === 'DEFAULT_POLICY_PATH'
        && value instanceof URL && value.protocol === 'file:' && value.href.startsWith(repoUrl);
      const serialized = isRepoPolicyUrl
        ? `repo-file:${value.href.slice(repoUrl.length)}`
        : JSON.stringify(value) ?? String(value);
      surface[name] = { kind: typeof value, valueSha256: sha256(serialized) };
    }
  }
  return surface;
}
