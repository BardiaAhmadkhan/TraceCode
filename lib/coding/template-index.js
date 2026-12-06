import { parse } from 'parse5';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';

const template =
  /\.(?:html?|phtml|php|twig|jinja2?|j2|jsp[x]?|cshtml|razor|erb|ejs|hbs|handlebars|mustache|gohtml|tmpl|tpl|vue|svelte|astro)$/i;
const names = ['id', 'data-testid', 'data-test', 'name', 'role', 'type', 'for', 'aria-label'];
const clean = (v) => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim().slice(0, 160) : '');
function literal(v) {
  return typeof v === 'string' && v.length <= 160 && !/[{}<>$@]|<%|%>/.test(v);
}
function maskTemplate(text, file) {
  // Preserve offsets and original line endings. Ignore code blocks, comments
  // and interpolation; a generated tag or an expression is never a source anchor.
  const masked = text.replace(
    /<\?[\s\S]*?(?:\?>|$)|<%[\s\S]*?(?:%>|$)|\{\{[\s\S]*?(?:\}\}|$)|\{%[\s\S]*?(?:%\}|$)|\{#[\s\S]*?(?:#\}|$)|@\*[\s\S]*?(?:\*@|$)/g,
    (raw) => raw.replace(/[^\r\n]/g, ' '),
  );
  if (/\.(?:cshtml|razor)$/i.test(file))
    return masked.replace(/^\s*@(code|functions)\s*\{[\s\S]*?^\}/gm, (r) => r.replace(/[^\r\n]/g, ' '));
  return masked;
}
function indexFile(text, file, hash, byTag, budget) {
  const masked = maskTemplate(text, file),
    tree = parse(masked, { sourceCodeLocationInfo: true });
  function walk(node, parents) {
    const loc = node.sourceCodeLocation?.startTag,
      tag = node.tagName;
    if (['script', 'style', 'textarea', 'noscript', 'head'].includes(tag)) return;
    let next = parents;
    if (loc && tag && !['html', 'body', 'template'].includes(tag)) {
      const attrs = {},
        d = node.sourceCodeLocation.attrs ?? {};
      for (const a of node.attrs ?? []) {
        if (![...names, 'class'].includes(a.name) || !literal(a.value) || !d[a.name]) continue;
        if (
          text.slice(d[a.name].startOffset, d[a.name].endOffset) !==
          masked.slice(d[a.name].startOffset, d[a.name].endOffset)
        )
          continue;
        attrs[a.name] = clean(a.value);
      }
      const directText = (node.childNodes ?? [])
        .filter(
          (ch) =>
            ch.nodeName === '#text' &&
            ch.sourceCodeLocation &&
            text.slice(ch.sourceCodeLocation.startOffset, ch.sourceCodeLocation.endOffset) ===
              masked.slice(ch.sourceCodeLocation.startOffset, ch.sourceCodeLocation.endOffset),
        )
        .map((ch) => ch.value)
        .join(' ');
      const element = { tag, attrs, label: clean(directText) };
      if (++budget.nodes > 240000)
        throw Error('The template index reached its element limit. Choose a source file directly.');
      let list = byTag.get(tag);
      if (!list) {
        list = [];
        byTag.set(tag, list);
      }
      list.push({ element, parents, file, hash, line: loc.startLine, column: loc.startCol });
      next = [element, ...parents].slice(0, 4);
    }
    for (const child of node.content?.childNodes ?? node.childNodes ?? []) walk(child, next);
  }
  walk(tree, []);
}
function evidence(source, rendered) {
  if (!rendered || source.tag !== rendered.tag) return null;
  const reasons = [];
  let score = 0,
    stable = 0;
  for (const key of names) {
    const a = source.attrs[key],
      b = rendered.attrs?.[key];
    if (!a || !b) continue;
    if (a !== b) {
      if (['id', 'data-test', 'data-testid', 'name', 'for'].includes(key)) return null;
      continue;
    }
    const points = ['id', 'data-test', 'data-testid'].includes(key)
      ? 12
      : ['name', 'for', 'aria-label'].includes(key)
        ? 6
        : 1;
    score += points;
    if (points >= 6) stable++;
    reasons.push(key);
  }
  const css = (source.attrs.class || '').split(/\s+/).filter(Boolean),
    live = new Set((rendered.attrs?.class || '').split(/\s+/));
  let classes = 0;
  for (const c of css) if (live.has(c)) classes++;
  if (classes) {
    score += Math.min(classes, 3);
    reasons.push('class');
  }
  if (source.label && source.label === clean(rendered.label)) {
    score += 6;
    stable++;
    reasons.push('literal text');
  }
  return { score, stable, reasons };
}
export async function buildTemplateIndex(root, files) {
  const map = new Map(),
    budget = { nodes: 0 };
  let bytes = 0;
  for (const [file, meta] of files) {
    if (!template.test(file)) continue;
    if (meta.size > 2 * 1024 * 1024 || bytes + meta.size > 48 * 1024 * 1024)
      throw Error('The template index reached its source limit. Choose a source file directly.');
    const text = await readFile(path.join(root, file), 'utf8');
    bytes += meta.size;
    indexFile(text, file, meta.hash, map, budget);
  }
  return map;
}
export function matchTemplate(index, trail) {
  if (!Array.isArray(trail) || !trail.length || trail.length > 5) return null;
  const matches = [];
  for (const row of index.get(trail[0].tag) ?? []) {
    const direct = evidence(row.element, trail[0]);
    if (!direct || direct.score < 1) continue;
    let score = direct.score,
      strong = direct.stable;
    for (let i = 0; i < Math.min(4, row.parents.length, trail.length - 1); i++) {
      const part = evidence(row.parents[i], trail[i + 1]);
      if (!part) break;
      if (part.score) {
        score += Math.min(part.score, 8) / (i + 1);
        if (part.stable) strong++;
      }
    }
    if (strong && score >= 6)
      matches.push({
        file: row.file,
        line: row.line,
        column: row.column,
        hash: row.hash,
        score,
        reason: direct.reasons.join(', '),
      });
  }
  matches.sort((a, b) => b.score - a.score || a.file.localeCompare(b.file) || a.line - b.line);
  if (!matches.length) return null;
  const top = matches[0];
  if (matches[1] && top.score - matches[1].score < 2)
    return {
      ambiguous: true,
      files: [
        ...new Set(matches.filter((m) => top.score - m.score < 2).map((m) => m.file + ':' + m.line)),
      ].slice(0, 4),
    };
  return top;
}
if (!isMainThread && workerData?.templateWorker) {
  const index = buildTemplateIndex(workerData.root, workerData.files);
  index.catch(() => {});
  parentPort.on('message', async ({ id, trail }) => {
    try {
      parentPort.postMessage({ id, match: matchTemplate(await index, trail) });
    } catch (e) {
      parentPort.postMessage({ id, error: e.message });
    }
  });
}
export class RenderedTemplates {
  constructor(snapshot) {
    this.next = 0;
    this.pending = new Map();
    const files = [...snapshot.files]
      .filter(([f]) => template.test(f))
      .map(([f, v]) => [f, { size: v.size, hash: v.hash }]);
    this.worker = new Worker(new URL(import.meta.url), {
      workerData: { templateWorker: true, root: snapshot.root, files },
      resourceLimits: { maxOldGenerationSizeMb: 192 },
      execArgv: [],
    });
    this.worker.on('message', (msg) => {
      const job = this.pending.get(msg.id);
      if (!job) return;
      this.pending.delete(msg.id);
      msg.error ? job.reject(Error(msg.error)) : job.resolve(msg.match);
    });
    const fail = (e) => {
      this.error = e;
      for (const job of this.pending.values()) job.reject(e);
      this.pending.clear();
    };
    this.worker.on('error', fail);
    this.worker.on('exit', () => fail(Error('The project template index closed.')));
  }
  match(trail) {
    if (this.error) return Promise.reject(this.error);
    if (this.pending.size >= 16)
      return Promise.reject(Error('The source index is busy. Choose the item again.'));
    const id = ++this.next;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.worker.postMessage({ id, trail });
    });
  }
  close() {
    return this.worker.terminate();
  }
}
