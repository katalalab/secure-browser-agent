// Pins the externally observable behavior of the CLI and the MCP server so that
// large mechanical refactors (such as splitting src/cli.mjs and src/mcp-server.mjs
// into parts) can be shown to change nothing. Golden data lives in
// test/fixtures/characterization and is produced by scripts/record-characterization.mjs.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  REPO_ROOT, createScratch, destroyScratch, exportSurface, loadFixture, runCase, runPool, sha256, stripRaw
} from './support/characterization.mjs';

const golden = loadFixture('golden.json');
const cases = loadFixture('cases.json');
const exportsGolden = loadFixture('exports.json');
const platformSkip = process.platform === golden.meta.platform
  ? false
  : `golden digests were recorded on ${golden.meta.platform}; this is ${process.platform}`;
// Sandbox-tier cases can reach browser/network code paths. They only run on macOS, under sandbox-exec.
const includeSandboxTier = process.env.SBA_CHARACTERIZE_SANDBOX === '1' && process.platform === 'darwin';

// Functions listed here were intentionally restructured; their source text may change
// while their name, kind and length (and, for listMcpTools, their output) may not.
// buildReadinessAudit now reads the entry files plus their split parts (cli-*.mjs, mcp-*.mjs);
// its output is pinned by the bare:readiness-audit and mcp:sba_readiness_audit cases.
const SOURCE_MAY_CHANGE = new Set([
  'src/mcp-server.mjs#callMcpTool',
  'src/mcp-server.mjs#listMcpTools',
  'src/readiness-audit.mjs#buildReadinessAudit'
]);

test('CLI and MCP outputs match the recorded digests', { skip: platformSkip, timeout: 900000 }, async () => {
  const selected = cases.filter((testCase) => testCase.tier === 'safe' || includeSandboxTier);
  const scratch = createScratch();
  const mismatches = [];
  try {
    await runPool(selected, 8, async (testCase) => {
      const actual = stripRaw(await runCase(scratch, testCase, { sandbox: process.platform === 'darwin' }));
      const expected = golden.cases[testCase.id];
      if (JSON.stringify(actual) !== JSON.stringify(expected)) {
        mismatches.push(`${testCase.id}: expected ${JSON.stringify(expected)} actual ${JSON.stringify(actual)}`);
      }
    });
  } finally {
    destroyScratch(scratch);
  }
  assert.deepEqual(mismatches.sort(), [], `${mismatches.length} of ${selected.length} cases changed behavior`);
});

test('every recorded case still exists in the case list', () => {
  assert.deepEqual(Object.keys(golden.cases).sort(), cases.map((testCase) => testCase.id).sort());
});

test('module export surfaces match the recorded surfaces', async () => {
  for (const [file, expected] of Object.entries(exportsGolden.modules)) {
    const actual = await exportSurface(path.join(REPO_ROOT, file));
    assert.deepEqual(Object.keys(actual), Object.keys(expected), `${file}: export names changed`);
    for (const name of Object.keys(expected)) {
      const want = { ...expected[name] };
      const have = { ...actual[name] };
      if (SOURCE_MAY_CHANGE.has(`${file}#${name}`)) {
        delete want.sourceSha256;
        delete have.sourceSha256;
      }
      assert.deepEqual(have, want, `${file}#${name}: export changed`);
    }
  }
});

test('function export fingerprints match for LF and CRLF source', async (t) => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'sba-function-export-'));
  t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));

  const source = 'export function sample() {\n  return 42;\n}\n';
  const lf = path.join(scratch, 'lf.mjs');
  const crlf = path.join(scratch, 'crlf.mjs');
  fs.writeFileSync(lf, source);
  fs.writeFileSync(crlf, source.replaceAll('\n', '\r\n'));

  assert.deepEqual(await exportSurface(crlf), await exportSurface(lf));
});

test('policy export fingerprints keep destinations across checkout paths', async (t) => {
  const scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sba-policy-export-')));
  t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));

  async function fingerprint(checkout, destination) {
    const repo = path.join(scratch, checkout);
    const src = path.join(repo, 'src');
    const file = path.join(src, 'policy.mjs');
    fs.mkdirSync(src, { recursive: true });
    fs.writeFileSync(file, `export const DEFAULT_POLICY_PATH = new URL(${JSON.stringify(destination)}, import.meta.url);\n`);
    return (await exportSurface(file, repo)).DEFAULT_POLICY_PATH.valueSha256;
  }

  const policy = '../config/example-policy.json';
  const expected = await fingerprint('checkout A', policy);
  assert.equal(await fingerprint('checkout B', policy), expected);
  assert.notEqual(await fingerprint('renamed', '../config/renamed-policy.json'), expected);
  assert.notEqual(await fingerprint('query', `${policy}?version=2`), expected);

  const outside = pathToFileURL(path.join(scratch, 'external-sibling', 'config', 'example-policy.json'));
  assert.equal(await fingerprint('external', outside.href), sha256(JSON.stringify(outside)));
  const https = new URL('https://example.invalid/example-policy.json');
  assert.equal(await fingerprint('https', https.href), sha256(JSON.stringify(https)));
});

test('listMcpTools returns the same tool definitions', async () => {
  const file = path.join(REPO_ROOT, 'src', 'mcp-server.mjs');
  const { listMcpTools } = await import(pathToFileURL(file).href);
  assert.equal(sha256(JSON.stringify(listMcpTools())), exportsGolden.behavior['src/mcp-server.mjs#listMcpTools']);
});

test('src/cli.mjs stays an export-free executable entry point declared as the sba bin', () => {
  const source = fs.readFileSync(path.join(REPO_ROOT, 'src', 'cli.mjs'), 'utf8');
  assert.match(source, /^#!\/usr\/bin\/env node\r?\n/);
  assert.doesNotMatch(source, /^export\s/m);
  assert.equal(JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8')).bin.sba, './src/cli.mjs');
});
