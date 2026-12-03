import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { buildExtractScript, buildInspectScript, buildObserveScript, buildOutlineScript, resolveObserveFields, selectObservedResult } from '../src/extract-script.mjs';
import { __test as cdpBackendTest, observeWithCdp, observeWithCdpPort, runRecipeWithCdp } from '../src/cdp-backend.mjs';

class FakeNode {
  constructor(attrs, { textContent = '' } = {}) {
    this.attrs = attrs;
    this.__slots = { textContent };
  }

  get textContent() { return this.__slots.textContent; }
}

class FakeHTMLElement extends FakeNode {
  constructor(attrs, { innerText = '', ...properties } = {}) {
    super(attrs, properties);
    this.__slots.innerText = innerText;
  }

  get innerText() { return this.__slots.innerText; }
}

class FakeElement extends FakeHTMLElement {
  constructor(attrs, {
    tagName = '', innerHTML = '', classList = [], queries = {}, innerText, textContent, ...properties
  } = {}) {
    super(attrs, { innerText, textContent });
    Object.assign(this.__slots, { tagName, innerHTML, classList, queries });
    Object.assign(this, properties);
  }

  get tagName() { return this.__slots.tagName; }
  get innerHTML() { return this.__slots.innerHTML; }
  get classList() { return this.__slots.classList; }

  getAttribute(name) {
    return this.attrs[name] ?? null;
  }

  matches(selector) {
    return selector.split(',').some(part => {
      const match = /^([a-z]+)\[([a-z]+)\]$/.exec(part);
      return match !== null && this.__slots.tagName.toLowerCase() === match[1] && Object.hasOwn(this.attrs, match[2]);
    });
  }

  querySelectorAll(selector) {
    return this.__slots.queries[selector] ?? [];
  }
}

class FakeFormElement extends FakeElement {
  constructor(attrs, { elements, tagName = 'FORM', ...properties } = {}) {
    super(attrs, { ...properties, tagName });
    this.__slots.elements = elements;
  }

  get elements() { return this.__slots.elements; }
}

const domGlobals = { Element: FakeElement, Node: FakeNode, HTMLElement: FakeHTMLElement, HTMLFormElement: FakeFormElement };
const fakeInput = name => new FakeElement({ name }, { tagName: 'INPUT', type: 'text', name });

function shadowFormMembers(form, ...controls) {
  for (const control of controls) {
    Object.defineProperty(form, control.name, { configurable: true, value: control, writable: true });
  }
}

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
    const scope = { ...domGlobals, document: { readyState: 'complete', querySelectorAll: () => anchors } };
    const fields = [field];
    const result = vm.runInNewContext(buildObserveScript({ fields }), scope);
    const selected = selectObservedResult(result, fields);
    assert.deepEqual(Array.from(selected[field], row => row.href), ['https://example.test/html', '/svg']);
  });
}

test('observation uses form attributes when controls shadow form properties', () => {
  const attributes = { id: 'f1', name: 'search-form', method: 'get', action: '/search' };
  const fakeForm = new FakeFormElement(attributes, { id: 'f1', method: 'get', elements: [] });
  const scope = { ...domGlobals, document: { readyState: 'complete', forms: [fakeForm] } };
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
    const fakeForm = new FakeFormElement(attributes, { ...attributes, action, getAttribute, elements: [action, getAttribute] });
    const scope = {
      ...domGlobals,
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
  const fakeForm = new FakeFormElement({ role: 'button', name: 'search-form', id: 'search' }, {
    tagName: 'FORM', name, id, type, elements: [name, id, type]
  });
  const scope = {
    ...domGlobals,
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
    ...domGlobals,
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

test('extraction reads form text, tag, and HTML when controls shadow tagName and textContent', () => {
  const controls = ['tagName', 'textContent'].map(fakeInput);
  const fakeForm = new FakeFormElement({}, {
    elements: controls, textContent: 'Search', innerHTML: '<span>Search</span>'
  });
  shadowFormMembers(fakeForm, ...controls);
  const [row] = vm.runInNewContext(buildExtractScript({ selector: 'form', fields: ['text', 'tag', 'html'] }), {
    ...domGlobals,
    document: { querySelectorAll: () => [fakeForm] }
  });
  assert.deepEqual({ ...row }, { index: 0, text: 'Search', tag: 'form', html: '<span>Search</span>' });
});

test('observation reads a form control row when an input shadows innerText', () => {
  const controls = ['innerText', 'labels'].map(fakeInput);
  const fakeForm = new FakeFormElement({ role: 'button' }, { elements: controls, innerText: '  Search\n  now  ' });
  shadowFormMembers(fakeForm, ...controls);
  const fields = ['controls'];
  const result = vm.runInNewContext(buildObserveScript({ fields }), {
    ...domGlobals,
    document: {
      readyState: 'complete',
      querySelectorAll: selector => selector === 'input,textarea,select,button,[role="button"],a[href]' ? [fakeForm] : []
    }
  });
  const [row] = selectObservedResult(result, fields).controls;
  assert.deepEqual({ ...row }, {
    tag: 'form', type: 'button', name: '', id: '', label: 'Search now', href: '', selector: 'form'
  });
});

test('observation uses the form aria-label when multiple controls are named labels', () => {
  const first = new FakeElement({ name: 'labels' }, { tagName: 'INPUT', type: 'text', innerText: 'First control text' });
  const second = new FakeElement({ name: 'labels' }, { tagName: 'INPUT', type: 'text', innerText: 'Second control text' });
  const form = new FakeFormElement({ role: 'button', 'aria-label': 'Form aria label' }, { elements: [first, second] });
  Object.defineProperty(form, 'labels', { configurable: true, value: [first, second] });
  const fields = ['controls'];
  const result = vm.runInNewContext(buildObserveScript({ fields }), {
    ...domGlobals,
    document: {
      readyState: 'complete',
      querySelectorAll: selector => selector === 'input,textarea,select,button,[role="button"],a[href]' ? [form] : []
    }
  });
  const [row] = selectObservedResult(result, fields).controls;
  assert.deepEqual({ ...row }, {
    tag: 'form', type: 'button', name: '', id: '', label: 'Form aria label', href: '',
    selector: 'form[aria-label="Form aria label"]'
  });
});

test('observation uses the associated label text for a listed input', () => {
  const label = new FakeElement({}, { tagName: 'LABEL', innerText: 'Email address', textContent: 'Email address' });
  const input = new FakeElement({ name: 'email' }, { tagName: 'INPUT', type: 'email', labels: [label] });
  const form = new FakeFormElement({}, { elements: [input] });
  const fields = ['forms'];
  const result = vm.runInNewContext(buildObserveScript({ fields }), {
    ...domGlobals,
    document: { readyState: 'complete', forms: [form] }
  });
  assert.equal(selectObservedResult(result, fields).forms[0].controls[0].label, 'Email address');
});

for (const builder of [buildObserveScript, buildOutlineScript]) {
  test(`${builder.name} enumerates listed controls when an input shadows elements`, () => {
    const elements = fakeInput('elements');
    const submit = new FakeElement({ name: 'send' }, { tagName: 'BUTTON', type: 'submit', name: 'send' });
    const fakeForm = new FakeFormElement({}, { elements: [elements, submit] });
    shadowFormMembers(fakeForm, elements);
    const fields = ['forms'];
    const result = vm.runInNewContext(builder({ fields }), {
      ...domGlobals,
      document: { readyState: 'complete', forms: [fakeForm], querySelectorAll: () => [] },
      location: { href: 'https://example.test/' }
    });
    const { forms } = builder === buildObserveScript ? selectObservedResult(result, fields) : result;
    assert.deepEqual(Array.from(forms[0].controls, ({ tag, type, name }) => ({ tag, type, name })), [
      { tag: 'input', type: 'text', name: 'elements' },
      { tag: 'button', type: 'submit', name: 'send' }
    ]);
  });
}

test('observation fails closed when the form getter yields no valid collection', () => {
  const fakeForm = new FakeFormElement({}, { elements: {} });
  assert.throws(() => vm.runInNewContext(buildObserveScript({ fields: ['forms'] }), {
    ...domGlobals,
    document: { readyState: 'complete', forms: [fakeForm] }
  }), /form controls unavailable/);
});

test('inspection computes form candidate hints when an input shadows matches', () => {
  const matches = fakeInput('matches');
  const fakeForm = new FakeFormElement({ role: 'listitem', 'aria-label': 'Search' }, {
    elements: [matches], classList: ['css-generated', 'item']
  });
  shadowFormMembers(fakeForm, matches);
  const peer = new FakeFormElement({ role: 'listitem' }, { elements: [], classList: ['item'] });
  const { candidates } = vm.runInNewContext(buildInspectScript(), {
    ...domGlobals,
    document: {
      title: 'Fixture',
      querySelectorAll: selector => selector === 'form.item' || selector.includes('[role="listitem"]') ? [fakeForm, peer] : []
    },
    location: { href: 'https://example.test/' }
  });
  assert.equal(candidates.length, 1);
  const [{ kind, selector, count, sampleFields }] = candidates;
  assert.deepEqual({ kind, selector, count, sampleFields: Array.from(sampleFields) }, {
    kind: 'form', selector: 'form.item', count: 2, sampleFields: ['text', 'tag', 'attr:aria-label']
  });
});

test('field-limited observation keeps socket-close errors retryable and hides other failures', async () => {
  const failingClient = (error) => ({ send: async () => { throw error; } });
  const fields = ['title'];

  for (const message of ['CDP socket closed', 'CDP socket is not open for Runtime.evaluate']) {
    await assert.rejects(cdpBackendTest.observeDocument(failingClient(new Error(message)), { fields }), (error) => {
      assert.equal(error.message, 'CDP socket closed');
      assert.equal(cdpBackendTest.isCdpSocketClosedError(error), true);
      return true;
    });
  }

  const pageError = { send: async () => ({ exceptionDetails: { text: 'secret page text' } }) };
  await assert.rejects(cdpBackendTest.observeDocument(pageError, { fields }), (error) => {
    assert.equal(error.message, 'observation unavailable');
    assert.equal(cdpBackendTest.isCdpSocketClosedError(error), false);
    return true;
  });
});
