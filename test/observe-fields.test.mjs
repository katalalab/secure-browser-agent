import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { buildExtractScript, buildObserveScript, buildOutlineScript, resolveObserveFields, selectObservedResult } from '../src/extract-script.mjs';
import { observeWithCdp, observeWithCdpPort, runRecipeWithCdp } from '../src/cdp-backend.mjs';

class FakeElement {
  constructor(attrs, properties) {
    this.attrs = attrs;
    Object.assign(this, properties);
  }

  getAttribute(name) {
    return this.attrs[name] ?? null;
  }
}

const fakeInput = name => new FakeElement({ name }, { tagName: 'INPUT', type: 'text', name });

test('title-only observation reads only the document title', () => {
  const scope = { document: { title: 'Fixture', readyState: 'complete' } };
  const result = vm.runInNewContext(buildObserveScript({ fields: ['title'] }), scope);
  assert.deepEqual({ ...result }, { title: 'Fixture' });
  scope.document.readyState = 'loading';
  assert.throws(() => vm.runInNewContext(buildObserveScript({ fields: ['title'] }), scope), /observation unavailable/);
});

for (const field of ['links', 'controls']) {
  test(`observation emits string hrefs for HTML and SVG anchors in ${field}`, () => {
    const anchors = [
      new FakeElement({ href: '/html' }, { tagName: 'A', href: 'https://example.test/html' }),
      new FakeElement({ href: '/svg' }, { tagName: 'a', href: { baseVal: '/svg' } })
    ];
    const scope = { Element: FakeElement, document: { readyState: 'complete', querySelectorAll: () => anchors } };
    const fields = [field];
    const result = vm.runInNewContext(buildObserveScript({ fields }), scope);
    const selected = selectObservedResult(result, fields);
    assert.deepEqual(Array.from(selected[field], row => row.href), ['https://example.test/html', '/svg']);
  });
}

test('observation uses form attributes when controls shadow form properties', () => {
  const attributes = { id: 'f1', name: 'search-form', method: 'get', action: '/search' };
  const fakeForm = new FakeElement(attributes, { id: 'f1', method: 'get', elements: [] });
  const scope = { Element: FakeElement, document: { readyState: 'complete', forms: [fakeForm] } };
  const fields = ['forms'];
  for (const names of [['name', 'action'], ['id', 'method']]) {
    for (const name of names) {
      const input = fakeInput(name);
      fakeForm[name] = input;
      fakeForm.elements.push(input);
    }
    const result = vm.runInNewContext(buildObserveScript({ fields }), scope);
    const { id, name, method, action } = selectObservedResult(result, fields).forms[0];
    assert.deepEqual({ id, name, method, action }, attributes);
  }
});

test('observation fields narrow policy and missing results stop the read', () => {
  const allowed = ['title', 'headings'];
  assert.deepEqual(resolveObserveFields(undefined, allowed), allowed);
  assert.deepEqual(resolveObserveFields(['title'], allowed), ['title']);
  assert.throws(() => resolveObserveFields(['links'], allowed), /outside policy/);
  for (const bad of [[], null, '', ['typo']]) assert.throws(() => resolveObserveFields(undefined, bad), /nonempty list/);
  for (const value of [{}, { title: null }, { title: {} }]) {
    assert.throws(() => selectObservedResult(value, ['title']), /unavailable/);
  }
  assert.throws(() => selectObservedResult({ counts: {} }, ['counts']), /unavailable/);
  assert.deepEqual(selectObservedResult({ headings: [], title: 'sample' }, ['headings']), { headings: [] });
});

const counts = { headings: 1, links: 1, forms: 1, controls: 1, tables: 0 };
const formControl = { tag: 'input', type: 'text', name: 'q', id: '', label: '' };
const form = { index: 0, id: '', name: '', method: 'get', action: '', controls: [formControl] };
const control = { ...formControl, href: '', selector: 'input[name="q"]' };

for (const [description, field, item] of [
  ['a null heading', 'headings', [null]],
  ['an unknown heading level', 'headings', [{ level: 'h4', text: 'Fixture' }]],
  ['an empty heading', 'headings', [{ level: 'h1', text: '' }]],
  ['a link missing href', 'links', [{ text: 'Fixture' }]],
  ['an empty link', 'links', [{ text: '', href: '' }]],
  ['an invalid form index', 'forms', [{ ...form, index: -1 }]],
  ['a malformed nested form control', 'forms', [{ ...form, controls: [{ ...formControl, label: null }] }]],
  ['a control missing selector', 'controls', [{ ...control, selector: undefined }]],
  ['an extra count key', 'counts', { ...counts, unexpected: 0 }],
  ['an empty URL', 'url', ''],
  ['a sparse result array', 'headings', Array(1)]
]) {
  test(`observation rejects ${description}`, () => {
    assert.throws(() => selectObservedResult({ [field]: item }, [field]), /observation unavailable/);
  });
}

test('observation accepts producer shapes and empty title and text sample on a blank page', () => {
  const value = {
    title: '',
    url: 'about:blank',
    counts,
    headings: [{ level: 'h1', text: 'Fixture' }],
    links: [{ text: '', href: 'https://example.test/' }],
    forms: [form],
    controls: [control],
    textSample: ''
  };
  assert.deepEqual(selectObservedResult(value, Object.keys(value)), value);
});

test('observation rejects sparse requested and allowed field lists', () => {
  const fields = ['title'];
  fields.length = 2;
  assert.throws(() => resolveObserveFields(fields, ['title']), /nonempty list/);
  assert.throws(() => resolveObserveFields(undefined, fields), /nonempty list/);
});

test('CDP port observation rejects sparse fields before connecting', async () => {
  const sparse = ['title'];
  sparse.length = 2;
  await assert.rejects(() => observeWithCdpPort('about:blank', 1, { fields: sparse }), /nonempty list of known names/);
});

test('CDP profile observation rejects sparse fields before preparing the profile', async (t) => {
  const sparse = ['title'];
  sparse.length = 2;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sba-observe-profile-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const profile = path.join(root, 'profile');
  fs.writeFileSync(profile, '');
  await assert.rejects(() => observeWithCdp('about:blank', profile, { fields: sparse }), /nonempty list of known names/);
});

test('recipe validates later observation fields before opening a browser or running prior steps', async () => {
  const recipe = { url: 'about:blank', steps: [{ type: 'outline' }, { type: 'observe', fields: ['links'] }] };
  await assert.rejects(() => runRecipeWithCdp(recipe, '', { observeFields: ['counts'] }), /outside policy/);
});

test('recipe rejects sparse steps during pre-validation', async () => {
  const steps = [{ type: 'outline' }];
  steps.length = 2;
  await assert.rejects(() => runRecipeWithCdp({ steps }, ''), /recipe steps must not contain holes/);
});

test('recipe rejects a sparse observe field list before checking navigation', async () => {
  const steps = [{ type: 'observe', fields: Array(1) }];
  await assert.rejects(() => runRecipeWithCdp({ steps }, ''), /nonempty list/);
});

function runObserveCli(t, stdout, { redactKeys = [], flags = [] } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sba-observe-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const policy = path.join(root, 'policy.json');
  fs.writeFileSync(policy, JSON.stringify({
    allowedOrigins: ['data:'],
    outputDir: path.join(root, 'runs'),
    profileDir: path.join(root, 'profiles'),
    redactKeys
  }));

  // Substitute only the browser subprocess so the CLI uses real parsing, redaction and output.
  const fixture = `
    import childProcess from 'node:child_process';
    import { syncBuiltinESMExports } from 'node:module';
    const { spawn } = childProcess;
    childProcess.spawn = (command, args, options) => {
      if (command !== 'agent-browser') throw new Error('unexpected subprocess');
      const stdout = args.at(-2) === 'eval' ? ${JSON.stringify(stdout)} : '';
      return spawn(process.execPath, ['-e',
        'process.stdin.resume(); process.stdin.on("end", () => process.stdout.write(' + JSON.stringify(stdout) + '));'
      ], options);
    };
    syncBuiltinESMExports();
    process.argv.splice(1, 0, 'src/cli.mjs');
    await import('./src/cli.mjs');
  `;
  const result = spawnSync(process.execPath, [
    '--input-type=module', '--eval', fixture,
    'observe', 'data:text/html,<title>Fixture</title>', '--policy', policy, ...flags
  ], { encoding: 'utf8', timeout: 10000 });
  assert.ifError(result.error);
  return result;
}

for (const [description, stdout, options, scopedError] of [
  ['parse failure', 'plain text\n', {}, /observation unavailable/],
  ['redaction failure', '{"title":"Fixture"}\n', { redactKeys: true }, /keys\.map is not a function/],
  ['output failure', '{"title":"Fixture"}\n', { flags: ['--out', '../fixture.json'] }, /invalid output path/]
]) {
  test(`unscoped observe forwards backend stdout on ${description}`, (t) => {
    const result = runObserveCli(t, stdout, options);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, stdout);
  });

  test(`scoped observe reports ${description} without forwarding stdout`, (t) => {
    const result = runObserveCli(t, stdout, { ...options, flags: [...(options.flags ?? []), '--fields', 'title'] });
    assert.equal(result.status, 1);
    assert.match(result.stderr, scopedError);
    assert.equal(result.stdout, '');
  });
}

for (const builder of [buildObserveScript, buildOutlineScript]) {
  test(`${builder.name} reads form attributes when controls shadow action and getAttribute`, () => {
    const attributes = { id: 'checkout', name: 'checkout-form', method: 'post', action: '/checkout' };
    const action = fakeInput('action');
    const getAttribute = fakeInput('getAttribute');
    const fakeForm = new FakeElement(attributes, { ...attributes, action, getAttribute, elements: [action, getAttribute] });
    const scope = {
      Element: FakeElement,
      document: { readyState: 'complete', forms: [fakeForm], querySelectorAll: () => [] },
      location: { href: 'https://example.test/' }
    };
    const fields = ['forms'];
    const result = vm.runInNewContext(builder({ fields }), scope);
    const { forms } = builder === buildObserveScript ? selectObservedResult(result, fields) : result;
    const { id, name, method, action: formAction } = forms[0];
    assert.deepEqual({ id, name, method, action: formAction }, attributes);
  });
}

test('observation emits string controls when a form shadows name, id, and type', () => {
  const [name, id, type] = ['name', 'id', 'type'].map(fakeInput);
  const fakeForm = new FakeElement({ role: 'button', name: 'search-form', id: 'search' }, {
    tagName: 'FORM', name, id, type, elements: [name, id, type]
  });
  const scope = {
    Element: FakeElement,
    document: {
      readyState: 'complete',
      querySelectorAll: selector => selector === 'input,textarea,select,button,[role="button"],a[href]' ? [fakeForm] : []
    }
  };
  const fields = ['controls'];
  const result = vm.runInNewContext(buildObserveScript({ fields }), scope);
  const [row] = selectObservedResult(result, fields).controls;
  assert.deepEqual({ ...row }, {
    tag: 'form', type: 'button', name: 'search-form', id: 'search', label: '', href: '', selector: '#search'
  });
});

function emptyHrefScope() {
  const anchor = new FakeElement({ href: '/path' }, { tagName: 'A', href: '' });
  return {
    Element: FakeElement,
    document: { readyState: 'complete', querySelectorAll: selector => selector === 'a[href]' ? [anchor] : [] }
  };
}

test('observation falls back to the href attribute when the anchor href property is empty', () => {
  const fields = ['links'];
  const result = vm.runInNewContext(buildObserveScript({ fields }), emptyHrefScope());
  const [link] = selectObservedResult(result, fields).links;
  assert.equal(link?.href, '/path');
});

test('extraction falls back to the href attribute when the anchor href property is empty', () => {
  const script = buildExtractScript({ selector: 'a[href]', fields: ['href'] });
  const [row] = vm.runInNewContext(script, emptyHrefScope());
  assert.equal(row.href, '/path');
});
