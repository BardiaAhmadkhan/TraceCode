import { typeScript } from './typescript.js';
import { createRequire } from 'node:module';
import { randomBytes } from 'node:crypto';
import { testPath } from './module-context.js';
import { maskedText } from '../security/credentials.js';

const js = /\.[cm]?[jt]sx?$/i,
  py = /\.pyi?$/i;
const thirdParty = /(?:^|\/)(?:vendor(?:ed)?|third[_-]party|generated|dist|build)(?:\/|$)|\.min\./i;
const maxEdges = 32768,
  maxPerFile = 192;
const require = createRequire(import.meta.url);
let pythonParser;

function declarations(file, source, mayRecover = true) {
  const found = [];
  if (!(js.test(file) ? /\b(?:import|export)\b/ : /\bimport\b/).test(source))
    return { found, complete: true };
  let complete = true;
  const prefix = (start) => {
    // The damaged top-level construct and everything following it are outside
    // the evidence. Reparse at most once, ending on a complete physical line.
    const end = mayRecover && start > 0 ? source.lastIndexOf('\n', start - 1) + 1 : 0;
    return { found: end ? declarations(file, source.slice(0, end), false).found : [], complete: false };
  };
  function add(raw, names, line, type) {
    if (raw.length > 300 || names.length > 200 || found.length === maxPerFile) {
      complete = false;
      return;
    }
    found.push({ raw, names, line, type });
  }
  if (js.test(file)) {
    const ts = typeScript();
    const ast = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, false);
    if (ast.parseDiagnostics.length) {
      const first = ast.parseDiagnostics.reduce((min, d) => Math.min(min, d.start ?? 0), source.length);
      const damaged = ast.statements.find((n) => n.end >= first) ?? ast.statements.at(-1);
      return prefix(damaged ? Math.min(first, damaged.getStart(ast)) : 0);
    }
    for (const node of ast.statements) {
      if (!(ts.isImportDeclaration(node) || ts.isExportDeclaration(node))) continue;
      const module = node.moduleSpecifier;
      if (!module || !ts.isStringLiteral(module) || !module.text.startsWith('.')) continue;
      add(module.text, '', ast.getLineAndCharacterOfPosition(module.getStart(ast)).line + 1, 'js');
    }
  } else {
    pythonParser ??= require('@lezer/python').parser;
    const tree = pythonParser.parse(source);
    const starts = [0];
    for (let i = 0; i < source.length; i++) if (source[i] === '\n') starts.push(i + 1);
    let line = 0,
      damagedStart;
    tree.iterate({
      enter(n) {
        if (damagedStart !== undefined) return false;
        if (n.type.isError) {
          let barrier = n.node;
          for (let parent = barrier.parent; parent?.parent; parent = barrier.parent) barrier = parent;
          damagedStart = barrier.from;
          return false;
        }
        if (n.name !== 'ImportStatement') return;
        while (line + 1 < starts.length && starts[line + 1] <= n.from) line++;
        const text = source
          .slice(n.from, n.to)
          .replace(/#[^\n]*/g, ' ')
          .replace(/\\\n/g, ' ')
          .replace(/[()\n]/g, ' ')
          .trim();
        const from = /^from\s+([.\w]+)\s+import\s+(.+)$/.exec(text);
        const ordinary = /^import\s+(.+)$/.exec(text);
        if (from) {
          // Each dot after the first ascends one package. The catalog root
          // may itself be a package, but its parent is outside our evidence.
          const level = from[1].match(/^\.+/)?.[0].length ?? 0;
          if (level > file.split('/').length) {
            complete = false;
            return;
          }
          const parts = from[2]
            .split(',')
            .map((v) => v.trim())
            .filter(Boolean);
          const names = parts.map((v) => /^([A-Za-z_]\w*)(?:\s+as\s+[A-Za-z_]\w*)?$/.exec(v)?.[1]);
          if (names.some((x) => !x)) {
            complete = false;
            return;
          }
          add(from[1], names.join(','), line + 1, 'py');
        } else if (ordinary) {
          for (const item of ordinary[1].split(',')) {
            const m = /^\s*([\w.]+)(?:\s+as\s+\w+)?\s*$/.exec(item);
            if (m) add(m[1], '', line + 1, 'py');
            else complete = false;
          }
        } else complete = false;
      },
    });
    if (damagedStart !== undefined) return prefix(damagedStart);
  }
  return { found, complete };
}

// Edges live for one source-catalog generation. A scoped query only reads
// authorized modules. Cached results are checked again against each new policy.
export class ModuleReferences {
  #scanned = new Map();
  #reverse = new Map();
  #cursors = new Map();
  #edgeCount = 0;
  #scope;
  constructor(atlas) {
    this.atlas = atlas;
    this.order = [...atlas.docs.keys()]
      .filter((f) => (js.test(f) || py.test(f)) && !thirdParty.test(f))
      .sort();
  }
  #index(file, visible) {
    if (this.#scanned.has(file)) return;
    const d = this.atlas.docs.get(file);
    const lines = d.meta.size <= 256 * 1024 ? this.atlas.search.rows(d) : null;
    let result;
    if (lines) {
      try {
        result = declarations(file, lines.join('\n'));
      } catch (e) {
        if (!(e instanceof RangeError)) throw e;
      }
    }
    if (!result) {
      this.#scanned.set(file, false);
      return;
    }
    let complete = result.complete;
    const seen = new Set();
    for (const edge of result.found) {
      const candidates = this.atlas.resolve(file, edge, visible);
      if (candidates.length !== 1) {
        if (candidates.length > 1) complete = false;
        continue;
      }
      const to = candidates[0];
      if (seen.has(to)) continue;
      seen.add(to);
      if (this.#edgeCount >= maxEdges) {
        complete = false;
        break;
      }
      let inbound = this.#reverse.get(to);
      if (!inbound) {
        inbound = new Map();
        this.#reverse.set(to, inbound);
      }
      inbound.set(file, edge.line);
      this.#edgeCount++;
    }
    this.#scanned.set(file, complete);
  }
  find(target, testsOnly, allowed, cursor, scope, partial) {
    if (!js.test(target) && !py.test(target)) return { hits: [], coverage: { status: 'unsupported' } };
    const language = js.test(target) ? js : py;
    // A hidden alternate extension must not affect whether a visible literal
    // resolves. Report uniqueness inside this selection. Switching selections
    // discards the old graph without multiplying its memory bound.
    if (this.#scope !== scope) {
      this.#scanned.clear();
      this.#reverse.clear();
      this.#edgeCount = 0;
      this.#scope = scope;
    }
    const visible = (f) => allowed(f) && maskedText(f) === f;
    const eligible = this.order.filter(
      (f) => f !== target && language.test(f) && visible(f) && (!testsOnly || testPath(f)),
    );
    const previous = cursor && this.#cursors.get(cursor);
    if (
      cursor &&
      (!previous ||
        previous.target !== target ||
        previous.scope !== scope ||
        previous.testsOnly !== testsOnly)
    )
      throw Error('The reference page is no longer current. Restart the search without a cursor.');
    let at = previous?.at ?? 0,
      unknown = previous?.unknown ?? 0,
      bytes = 0,
      visited = 0;
    const hits = [];
    while (at < eligible.length && visited < 160 && hits.length < 4) {
      const file = eligible[at],
        d = this.atlas.docs.get(file);
      if (visited && bytes + Math.min(d.meta.size, 256 * 1024) > 2 * 1024 * 1024) break;
      visited++;
      bytes += Math.min(d.meta.size, 256 * 1024);
      at++;
      this.#index(file, visible);
      if (!this.#scanned.get(file)) unknown++;
      const line = this.#reverse.get(target)?.get(file);
      if (line)
        hits.push({
          file,
          line,
          hash: d.meta.hash,
          reason: 'Literal local import matching ' + target + ' in this selection',
          first: line,
          last: line + 3,
        });
    }
    const coverage = {
      status: partial || unknown || at < eligible.length ? 'partial' : 'scanned',
      examined: at,
      eligible: eligible.length,
      uncertain: unknown,
    };
    if (at < eligible.length) {
      const next = randomBytes(12).toString('hex');
      this.#cursors.set(next, { target, scope, testsOnly, at, unknown });
      coverage.nextCursor = next;
      if (this.#cursors.size > 32) this.#cursors.delete(this.#cursors.keys().next().value);
    }
    return { hits, coverage, targetHash: this.atlas.docs.get(target).meta.hash };
  }
}
