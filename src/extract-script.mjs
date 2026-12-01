export function buildExtractScript({ selector = 'body', limit = 50, fields = ['text', 'href'] } = {}) {
  const normalizedFields = fields.map((field) => field.trim()).filter(Boolean);
  return `
(() => {
const selector = ${JSON.stringify(selector)};
const limit = ${Number(limit) || 50};
const fields = ${JSON.stringify(normalizedFields)};
const attrOf = (el, name) => {
  try {
    const v = Element.prototype.getAttribute.call(el, name);
    return typeof v === 'string' ? v : '';
  } catch { return ''; }
};
const strProp = (el, name) => {
  let v;
  try { v = el[name]; } catch { v = undefined; }
  if (typeof v === 'string' && v !== '') return v;
  return attrOf(el, name);
};
const pick = (element, field) => {
  if (field === 'text') return element.innerText || element.textContent || '';
  if (field === 'html') return element.innerHTML || '';
  if (field === 'tag') return element.tagName.toLowerCase();
  if (field === 'role') return attrOf(element, 'role');
  if (field === 'href') return strProp(element, 'href');
  if (field === 'src') return strProp(element, 'src');
  if (field.startsWith('attr:')) return attrOf(element, field.slice(5));
  return '';
};
return Array.from(document.querySelectorAll(selector)).slice(0, limit).map((element, index) => {
  const row = { index };
  for (const field of fields) row[field] = pick(element, field);
  return row;
});
})()
`;
}

export function buildOutlineScript({ linkLimit = 100 } = {}) {
  return `
(() => {
const text = (node) => (node?.innerText || node?.textContent || '').trim().replace(/\\s+/g, ' ');
const attrOf = (el, name) => {
  try {
    const v = Element.prototype.getAttribute.call(el, name);
    return typeof v === 'string' ? v : '';
  } catch { return ''; }
};
const strProp = (el, name) => {
  let v;
  try { v = el[name]; } catch { v = undefined; }
  if (typeof v === 'string' && v !== '') return v;
  return attrOf(el, name);
};
return ({
  title: document.title,
  url: location.href,
  headings: Array.from(document.querySelectorAll('h1,h2,h3')).map((node) => ({
    level: node.tagName.toLowerCase(),
    text: text(node)
  })).filter((row) => row.text),
  links: Array.from(document.querySelectorAll('a[href]')).slice(0, ${Number(linkLimit) || 100}).map((node) => ({
    text: text(node),
    href: strProp(node, 'href')
  })),
  forms: Array.from(document.forms).map((form, index) => ({
    index,
    id: strProp(form, 'id'),
    name: strProp(form, 'name'),
    method: (strProp(form, 'method') || 'get').toLowerCase(),
    action: strProp(form, 'action'),
    controls: Array.from(form.elements).map((control) => ({
      tag: control.tagName.toLowerCase(),
      type: strProp(control, 'type'),
      name: strProp(control, 'name'),
      id: strProp(control, 'id'),
      label: text(control.labels?.[0])
    }))
  })),
  tables: Array.from(document.querySelectorAll('table')).map((table, index) => ({
    index,
    caption: text(table.caption),
    headers: Array.from(table.querySelectorAll('th')).map((node) => text(node)).filter(Boolean),
    rows: table.querySelectorAll('tbody tr, tr').length
  }))
});
})()
`;
}

function isArrayOf(value, validate) {
  if (!Array.isArray(value)) return false;
  for (let index = 0; index < value.length; index += 1) {
    if (!Object.hasOwn(value, index) || !validate(value[index])) return false;
  }
  return true;
}

const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value);

function recordOf(shape) {
  const entries = Object.entries(shape);
  return value => isRecord(value) && Reflect.ownKeys(value).length === entries.length
    && entries.every(([key, validate]) => Object.hasOwn(value, key) && validate(value[key]));
}

const isString = value => typeof value === 'string';
const isNonemptyString = value => isString(value) && value.length > 0;
const isCount = value => Number.isSafeInteger(value) && value >= 0;
const COUNT_FIELDS = ['headings', 'links', 'forms', 'controls', 'tables'];

const isHeading = recordOf({ level: value => ['h1', 'h2', 'h3'].includes(value), text: isNonemptyString });
const isLink = recordOf({ text: isString, href: isString });
const controlShape = { tag: isNonemptyString, type: isString, name: isString, id: isString, label: isString };
const isFormControl = recordOf(controlShape);
const isControl = recordOf({ ...controlShape, href: isString, selector: isNonemptyString });
const isForm = recordOf({
  index: isCount,
  id: isString,
  name: isString,
  method: isNonemptyString,
  action: isString,
  controls: value => isArrayOf(value, isFormControl)
});

const observeValidators = {
  title: isString, // The document may have no title.
  url: isNonemptyString,
  counts: recordOf(Object.fromEntries(COUNT_FIELDS.map(key => [key, isCount]))),
  headings: value => isArrayOf(value, isHeading),
  links: value => isArrayOf(value, link => isLink(link) && (link.text !== '' || link.href !== '')),
  forms: value => isArrayOf(value, isForm),
  controls: value => isArrayOf(value, isControl),
  textSample: isString // The document may have no text in its main element or body.
};
const OBSERVE_FIELDS = Object.keys(observeValidators);

export function resolveObserveFields(requested, allowed) {
  for (const list of [requested, allowed]) {
    if (list !== undefined && (!isArrayOf(list, key => OBSERVE_FIELDS.includes(key)) || !list.length)) {
      throw new Error('observe fields must be a nonempty list of known names');
    }
  }
  if (allowed && requested?.some(key => !allowed.includes(key))) {
    throw new Error('requested observe field is outside policy');
  }
  return requested ?? allowed;
}

export function selectObservedResult(value, fields) {
  if (!isRecord(value)) throw new Error('observation unavailable');
  const result = {};
  for (const field of fields) {
    if (!Object.hasOwn(observeValidators, field) || !Object.hasOwn(value, field)) {
      throw new Error('observation unavailable');
    }
    const item = value[field];
    if (!observeValidators[field](item)) throw new Error('observation unavailable');
    result[field] = field === 'counts'
      ? Object.fromEntries(COUNT_FIELDS.map(key => [key, item[key]]))
      : item;
  }
  return result;
}

export function buildObserveScript({ fields, linkLimit = 25, controlLimit = 40, textLimit = 600 } = {}) {
  const selected = resolveObserveFields(fields);
  return `
(() => {
const text = (node) => (node?.innerText || node?.textContent || '').trim().replace(/\\s+/g, ' ');
const attrOf = (el, name) => {
  try {
    const v = Element.prototype.getAttribute.call(el, name);
    return typeof v === 'string' ? v : '';
  } catch { return ''; }
};
const strProp = (el, name) => {
  let v;
  try { v = el[name]; } catch { v = undefined; }
  if (typeof v === 'string' && v !== '') return v;
  return attrOf(el, name);
};
const esc = (value) => globalThis.CSS?.escape ? CSS.escape(value) : String(value).replace(/"/g, '\\\\"');
const selectorFor = (node) => {
  if (!node?.tagName) return '';
  const tag = node.tagName.toLowerCase();
  const id = strProp(node, 'id');
  if (id) return \`#\${esc(id)}\`;
  const name = strProp(node, 'name');
  if (name) return \`\${tag}[name="\${esc(name)}"]\`;
  const label = attrOf(node, 'aria-label');
  if (label) return \`\${tag}[aria-label="\${esc(label)}"]\`;
  return tag;
};
const controls = () => Array.from(document.querySelectorAll('input,textarea,select,button,[role="button"],a[href]')).slice(0, ${Number(controlLimit) || 40}).map((node) => ({
  tag: node.tagName.toLowerCase(),
  type: strProp(node, 'type') || attrOf(node, 'role') || '',
  name: strProp(node, 'name'),
  id: strProp(node, 'id'),
  label: text(node.labels?.[0]) || attrOf(node, 'aria-label') || text(node),
  href: strProp(node, 'href'),
  selector: selectorFor(node)
}));
const read = {
  title: () => document.title,
  url: () => location.href,
  counts: () => ({
    headings: document.querySelectorAll('h1,h2,h3').length,
    links: document.querySelectorAll('a[href]').length,
    forms: document.forms.length,
    controls: document.querySelectorAll('input,textarea,select,button,[role="button"],a[href]').length,
    tables: document.querySelectorAll('table').length
  }),
  headings: () => Array.from(document.querySelectorAll('h1,h2,h3')).slice(0, 12).map((node) => ({
    level: node.tagName.toLowerCase(),
    text: text(node)
  })).filter((row) => row.text),
  links: () => Array.from(document.querySelectorAll('a[href]')).slice(0, ${Number(linkLimit) || 25}).map((node) => ({
    text: text(node),
    href: strProp(node, 'href')
  })).filter((row) => row.text || row.href),
  forms: () => Array.from(document.forms).slice(0, 8).map((form, index) => ({
    index,
    id: strProp(form, 'id'),
    name: strProp(form, 'name'),
    method: (strProp(form, 'method') || 'get').toLowerCase(),
    action: strProp(form, 'action'),
    controls: Array.from(form.elements).slice(0, 20).map((control) => ({
      tag: control.tagName.toLowerCase(),
      type: strProp(control, 'type'),
      name: strProp(control, 'name'),
      id: strProp(control, 'id'),
      label: text(control.labels?.[0]) || attrOf(control, 'aria-label')
    }))
  })),
  controls,
  textSample: () => text(document.querySelector('main') || document.body).slice(0, ${Number(textLimit) || 600})
};
${selected ? "if (!['interactive', 'complete'].includes(document.readyState)) throw new Error('observation unavailable');" : ''}
return Object.fromEntries(${JSON.stringify(selected ?? OBSERVE_FIELDS)}.map(field => [field, read[field]()]));
})()
`;
}

export function buildInspectScript({ candidateLimit = 20, sampleLimit = 3 } = {}) {
  return `
(() => {
const text = (node) => (node?.innerText || node?.textContent || '').trim().replace(/\\s+/g, ' ');
const attrOf = (el, name) => {
  try {
    const v = Element.prototype.getAttribute.call(el, name);
    return typeof v === 'string' ? v : '';
  } catch { return ''; }
};
const strProp = (el, name) => {
  let v;
  try { v = el[name]; } catch { v = undefined; }
  if (typeof v === 'string' && v !== '') return v;
  return attrOf(el, name);
};
const esc = (value) => globalThis.CSS?.escape ? CSS.escape(value) : String(value).replace(/"/g, '\\\\"');
const selectorFor = (node) => {
  if (!node?.tagName) return '';
  const tag = node.tagName.toLowerCase();
  const id = strProp(node, 'id');
  if (id) return \`#\${esc(id)}\`;
  const testId = attrOf(node, 'data-testid') || attrOf(node, 'data-test') || attrOf(node, 'data-qa');
  if (testId) return \`\${tag}[data-testid="\${esc(testId)}"],\${tag}[data-test="\${esc(testId)}"],\${tag}[data-qa="\${esc(testId)}"]\`;
  const cls = Array.from(node.classList || []).filter((item) => item && !/^css-/.test(item)).slice(0, 2);
  if (cls.length) return \`\${tag}.\${cls.map(esc).join('.')}\`;
  return tag;
};
const fieldHints = (node) => {
  const hints = ['text', 'tag'];
  if (node.matches?.('a[href]')) hints.push('href');
  if (node.matches?.('img[src],source[src]')) hints.push('src', 'attr:alt');
  for (const name of ['title', 'aria-label', 'datetime', 'data-testid']) {
    if (attrOf(node, name)) hints.push(\`attr:\${name}\`);
  }
  return Array.from(new Set(hints));
};
const sampleRows = (selector) => Array.from(document.querySelectorAll(selector)).slice(0, ${Number(sampleLimit) || 3}).map((node, index) => ({
  index,
  text: text(node).slice(0, 180),
  href: strProp(node, 'href'),
  src: strProp(node, 'src')
}));
const candidateMap = new Map();
for (const row of Array.from(document.querySelectorAll('main li, main article, main [role="listitem"], main tr, li, article, [role="listitem"], tr'))
  .map((node) => ({ node, selector: selectorFor(node), count: 0 }))
  .filter((row) => row.selector)
  .map((row) => ({ ...row, count: document.querySelectorAll(row.selector).length }))
  .filter((row) => row.count > 1)) {
  if (!candidateMap.has(row.selector)) candidateMap.set(row.selector, row);
}
const repeated = Array.from(candidateMap.values())
  .sort((a, b) => b.count - a.count)
  .slice(0, ${Number(candidateLimit) || 20})
  .map(({ node, selector, count }) => ({
    kind: node.tagName.toLowerCase(),
    selector,
    count,
    sampleFields: fieldHints(node),
    sampleRows: sampleRows(selector)
  }));
const tables = Array.from(document.querySelectorAll('table')).slice(0, 10).map((table, index) => ({
  index,
  selector: selectorFor(table),
  caption: text(table.caption),
  headers: Array.from(table.querySelectorAll('th')).map((node) => text(node)).filter(Boolean),
  rows: table.querySelectorAll('tbody tr, tr').length
}));
const links = {
  selector: 'a[href]',
  count: document.querySelectorAll('a[href]').length,
  sampleFields: ['text', 'href'],
  sampleRows: sampleRows('a[href]')
};
return {
  title: document.title,
  url: location.href,
  candidates: repeated,
  tables,
  links
};
})()
`;
}
