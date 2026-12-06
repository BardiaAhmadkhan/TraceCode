import path from 'node:path';
import { typeScript } from './typescript.js';

import { verifiedText } from './files.js';
const posix = path.posix;
const js = /\.[cm]?[jt]sx?$/i;
const implementation =
  /\.(?:[cm]?[jt]sx?|py|pyi|rs|go|rb|php|cpp|hpp|cc|cxx|h|c|cs|java|kt|swift|sql|vue|svelte|dart)$/i;
export const testPath = (file) =>
  /(?:^|\/)(?:__tests__|tests?|specs?)(?:\/|$)|(?:[._-](?:tests?|spec)|^test_[^/]+)\.[^/]+$|\/test_[^/]+\.[^/]+$/i.test(
    file,
  );
const vendor = /(?:^|\/)(?:vendor(?:ed)?|third[_-]party|generated|dist|build)(?:\/|$)|\.min\./i;
export const firstPartySource = (file) =>
  implementation.test(file) && !testPath(file) && !vendor.test(file);
const terms = (s) =>
  new Set(
    (
      s
        .replace(/([a-z])([A-Z])/g, '$1 $2')
        .toLowerCase()
        .match(/[a-z0-9]{2,}/g) || []
    ).map((x) => (x.length > 4 ? x.replace(/s$/, '') : x)),
  );
const codeTerms = (s) =>
  [
    ...new Set(
      s.match(
        /\b(?:[A-Za-z][A-Za-z0-9]*(?:_[A-Za-z0-9]+)+|[a-z]+[A-Z][A-Za-z0-9]*|[A-Z][a-z]+[A-Z][A-Za-z0-9]*)\b/g,
      ) || [],
    ),
  ].slice(0, 32);
function strength(hay, words) {
  const own = terms(hay);
  let n = 0;
  for (const t of words) if (own.has(t)) n += Math.min(t.length, 9);
  return n;
}
// Edges describe literal project-local declarations. Unresolved, computed and external
// imports never become asserted runtime relationships.
export function sourceImports(file, rows) {
  const out = [],
    seen = new Set();
  function add(raw, names, line, type) {
    if (!raw || raw.length > 300 || out.length >= 192) return;
    const key = type + '\0' + raw + '\0' + names;
    if (!seen.has(key)) {
      seen.add(key);
      out.push({ raw, names: names.slice(0, 200), line, type });
    }
  }
  if (js.test(file)) {
    const source = rows.join('\n'),
      refs = typeScript().preProcessFile(source, true, true).importedFiles;
    let line = 0,
      start = 0;
    for (const ref of refs) {
      if (out.length >= 192) break;
      while (line < rows.length - 1 && start + rows[line].length < ref.pos) {
        start += rows[line].length + 1;
        line++;
      }
      if (!ref.fileName.startsWith('.')) continue;
      const content = rows[line],
        names = /(?:import|export)\s+(?:type\s+)?(.{1,270}?)\s+from\b/.exec(content)?.[1] ?? '';
      add(ref.fileName, names, line + 1, 'js');
    }
    return out;
  }
  let goGroup = false;
  for (let i = 0; i < rows.length && out.length < 192; i++) {
    const line = rows[i];
    if (line.length > 3000) continue;
    let m;
    if (/\.pyi?$/.test(file)) {
      m = /^\s*from\s+([\w.]+)\s+import\s+([\w ,()]+)|^\s*import\s+([\w.]+)/.exec(line);
      if (m) add(m[1] ?? m[3], m[2] ?? '', i + 1, 'py');
    } else if (/\.(?:[hc]|cpp|hpp|cc|cxx)$/.test(file)) {
      m = /^\s*#\s*include\s*[<"]([\w./+-]+)[>"]/.exec(line);
      if (m) add(m[1], '', i + 1, 'header');
    } else if (/\.go$/.test(file)) {
      if (/^\s*import\s*\(\s*(?:\/\/.*)?$/.test(line)) {
        goGroup = true;
        continue;
      }
      if (/^\s*\)/.test(line)) {
        goGroup = false;
        continue;
      }
      if (!goGroup && !/^\s*import\s+/.test(line)) continue;
      m = /^\s*(?:import\s+)?(?:[\w.]+\s+)?"([a-zA-Z0-9._/-]+)"(?:\s*\/\/.*)?\s*$/.exec(line);
      if (m) add(m[1], '', i + 1, 'go');
    } else if (/\.rs$/.test(file)) {
      m = /^\s*(?:pub\s+)?mod\s+(\w+)\s*;|^\s*(?:pub\s+)?use\s+(crate|self|super)::([\w:]+)/.exec(line);
      if (m) add(m[1] ?? m[2] + '::' + m[3], '', i + 1, 'rust');
    } else if (/\.(?:java|kt)$/.test(file)) {
      m = /^\s*import\s+(?:static\s+)?([\w.]+)/.exec(line);
      if (m) add(m[1], '', i + 1, 'jvm');
    }
  }
  return out;
}
const filler = new Set(
  'the and for from with including without also have this that should when existing second first change these both only all public display result values value current field before after project source output input make function correctly longer shorter returns return default requested'.split(
    ' ',
  ),
);
function stem(t) {
  return t
    .replace(/(?:ations?|ations|ation)$/, 'at')
    .replace(/(?:ting|ters?|ting|tted)$/, 't')
    .replace(/(?:ing|ed|ers?|ion)$/, '')
    .replace(/s$/, '');
}
export function describeModule(file, rows, limit = 500) {
  if (!implementation.test(file) || vendor.test(file) || testPath(file)) return [];
  const summaries = [];
  for (let i = 0; i < rows.length && summaries.length < limit; i++) {
    const m =
      /^\s*(?:(?:export|default|async|static|pub|public|private|protected|virtual|inline|abstract|final)\s+)*(?:(?:def|class|fn|function|func|struct|enum|interface|type|trait)\s+(?:\([^)]*\)\s*)?([A-Za-z_$]\w*)|(?:[A-Za-z_$][\w:<>]*\s+)?([A-Za-z_$][\w$]*)\s*\([^;{}]{0,220}\)\s*(?:\{|=>|const\b))/.exec(
        rows[i],
      );
    const name = m?.[1] ?? m?.[2];
    if (!name || /^(if|for|while|switch|catch|return|super|constructor)$/.test(name)) continue;
    const words = [...terms(name.replaceAll('_', ' '))].filter((t) => !filler.has(t)).map(stem);
    summaries.push({ name, words, line: i + 1 });
  }
  return summaries;
}
const anchorLine = (line) =>
  line.length <= 1000 &&
  /^\s*(?:(?:export|public|private|static|async|template|abstract|inline|const|function|def|class|fn|type|interface|func|struct|enum|let|var)\b|[A-Za-z_$]\w*\s*\()/.test(
    line,
  );
export class ModuleContext {
  constructor(search) {
    this.search = search;
    this.docs = new Map(search.documents.map((d) => [d.file, d]));
    this.exports = new Map();
    this.goFiles = new Map();
    this.anchorCandidates = new Map();
    this.goModules = new Map();
    for (const d of search.documents) {
      if (d.file.endsWith('.go') && !testPath(d.file)) {
        const folder = posix.dirname(d.file);
        if (!this.goFiles.has(folder)) this.goFiles.set(folder, []);
        this.goFiles.get(folder).push(d.file);
      }
      if (d.unreadable || vendor.test(d.file)) continue;
      const key = d.file
        .replace(/\.[^/.]+$/, '')
        .split('/')
        .at(-1);
      if (!this.exports.has(key)) this.exports.set(key, []);
      this.exports.get(key).push(d.file);
    }
  }
  resolve(file, edge, visible) {
    const dir = posix.dirname(file),
      r = edge.raw;
    let candidates = [];
    if (edge.type === 'js') {
      const v = posix.join(dir, r),
        b = v.replace(/\.[cm]?js$/, '');
      candidates = [
        v,
        ...['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.mts', '.cts'].flatMap((ext) => [
          b + ext,
          v + '/index' + ext,
        ]),
      ];
    } else if (edge.type === 'py') {
      const dots = r.match(/^\.+/)?.[0].length ?? 0;
      let base = dots ? dir : '';
      for (let i = 1; i < dots; i++) base = posix.dirname(base);
      const v = posix.join(base, r.slice(dots).replaceAll('.', '/'));
      for (const name of edge.names
        .split(',')
        .map((n) => n.trim().split(/\s+/)[0])
        .filter((n) => /^\w+$/.test(n)))
        candidates.push(posix.join(v, name + '.py'), posix.join(v, name, '__init__.py'));
      candidates.push(v + '.py', v + '/__init__.py');
      if (!dots) candidates.push(...candidates.map((f) => 'src/' + f));
    } else if (edge.type === 'header') {
      candidates = [posix.join(dir, r), r, 'include/' + r, 'src/' + r];
    } else if (edge.type === 'go') {
      let base = dir;
      for (;;) {
        const mod = base === '.' ? 'go.mod' : base + '/go.mod';
        // go.mod can be outside the text search catalog. Only use a verified manifest.
        const meta = this.search.snapshot.files.get(mod);
        if (meta) {
          let name = this.goModules.get(mod);
          try {
            if (!name) {
              name = /^\s*module\s+([^\s/][^\s]*)\s*$/m.exec(
                verifiedText(this.search.snapshot.root, mod, meta.hash),
              )?.[1];
              if (name) this.goModules.set(mod, name);
            }
          } catch {
            return [];
          }
          if (!name || (r !== name && !r.startsWith(name + '/'))) return [];
          const directory = posix.join(base, r.slice(name.length).replace(/^\//, ''));
          return (this.goFiles.get(directory) ?? []).slice(0, 8);
        }
        if (base === '.') break;
        base = posix.dirname(base);
      }
    } else if (edge.type === 'rust') {
      let pieces = r.split('::'),
        base = dir;
      if (pieces[0] === 'crate') {
        const parts = file.split('/'),
          i = parts.lastIndexOf('src');
        if (i < 0) return [];
        base = parts.slice(0, i + 1).join('/');
        pieces.shift();
      } else if (pieces[0] === 'self') pieces.shift();
      else if (pieces[0] === 'super') {
        base = posix.dirname(dir);
        pieces.shift();
      }
      while (pieces.length) {
        const v = posix.join(base, ...pieces);
        candidates.push(v + '.rs', v + '/mod.rs');
        pieces.pop();
      }
    } else if (edge.type === 'jvm') {
      const bits = r.split('.');
      for (let i = bits.length; i > 0; i--) {
        const name = bits[i - 1];
        const matches = (this.exports.get(name) ?? []).filter((f) =>
          f.replace(/\.(java|kt)$/, '').endsWith('/' + bits.slice(0, i).join('/')),
        );
        if (matches.length === 1) return matches;
      }
    }
    return [...new Set(candidates)]
      .filter((f) => this.docs.has(f) && (visible ? visible(f) : f !== file))
      .slice(0, 3);
  }
  candidateLines(doc, rows) {
    if (this.search.documents.length < 48 || rows.length < 128) return null;
    let positions = this.anchorCandidates.get(doc);
    if (positions) this.anchorCandidates.delete(doc);
    else {
      const found = [];
      for (let i = 0; i < Math.min(rows.length, 12000); i++) if (anchorLine(rows[i])) found.push(i);
      positions = Uint16Array.from(found);
    }
    this.anchorCandidates.set(doc, positions);
    if (this.anchorCandidates.size > 32)
      this.anchorCandidates.delete(this.anchorCandidates.keys().next().value);
    return positions;
  }
  neighbors(file, query) {
    const doc = this.docs.get(file);
    if (!doc) return [];
    const rows = this.search.rows(doc);
    if (!rows) return [];
    const words = terms(query),
      names = codeTerms(query);
    const edges = (doc.imports ??= sourceImports(file, rows));
    const linked = [];
    const linkedTargets = edges
      .flatMap((e) =>
        this.resolve(file, e).map((f) => ({
          e,
          f,
          rank:
            strength(e.raw + ' ' + e.names + ' ' + f, words) +
            names.filter((n) => e.names.includes(n)).length * 12,
        })),
      )
      .filter((x) => !vendor.test(x.f))
      .sort((a, b) => b.rank - a.rank || a.e.line - b.e.line)
      .slice(0, 10);
    for (const { e, f, rank: score } of linkedTargets) {
      const target = this.docs.get(f),
        targetRows = this.search.rows(target);
      if (!targetRows) continue;
      let anchor = 1,
        best = 0;
      const symbols = [...names, ...(e.names.match(/[A-Za-z_][A-Za-z0-9_]{2,}/g) ?? [])].filter(
        (n) => n !== 'import' && n !== 'type',
      );
      const candidates = this.candidateLines(target, targetRows);
      const count = candidates?.length ?? Math.min(targetRows.length, 12000);
      for (let j = 0; j < count; j++) {
        const i = candidates?.[j] ?? j,
          l = targetRows[i];
        if (!candidates && !anchorLine(l)) continue;
        const s = strength(l, words) + symbols.reduce((v, n) => v + (l.includes(n) ? 12 : 0), 0);
        if (s > best) {
          best = s;
          anchor = i + 1;
        }
      }
      linked.push({
        file: f,
        anchor,
        score: score + Math.min(best, 24) + (testPath(file) && !testPath(f) ? 6 : 0),
        reason: 'Local import in ' + file + ':' + e.line,
        depth: 1,
      });
    }
    return linked
      .sort((a, b) => b.score - a.score || a.file.localeCompare(b.file, 'en'))
      .filter((e, i, a) => a.findIndex((x) => x.file === e.file) === i);
  }
  outline(file, offset = 0) {
    const d = this.docs.get(file),
      rows = d && this.search.rows(d);
    if (!rows) return null;
    const symbols = d.symbols ?? describeModule(file, rows);
    return {
      file,
      hash: d.meta.hash,
      symbols: symbols.slice(offset, offset + 12).map(({ name, line }) => ({ name, line })),
      nextOffset: offset + 12 < symbols.length ? offset + 12 : null,
    };
  }
  importers(file, allowed) {
    if (!this.search.db || !this.search.built) return [];
    let name = posix.basename(file).replace(/\.[^/.]+$/, '');
    if (/^(?:index|__init__|mod)$/.test(name)) name = posix.basename(posix.dirname(file));
    const ts = [...terms(name)].slice(0, 6);
    if (!ts.length) return [];
    const rows = this.search.db
      .prepare('SELECT rowid FROM passage WHERE passage MATCH ? ORDER BY rank LIMIT 96')
      .all(ts.map((w) => '"' + w + '"').join(' AND '));
    const seen = new Set(),
      out = [];
    for (const row of rows) {
      const d = this.search.blocks[Number(row.rowid) - 1]?.doc;
      if (!d || d.file === file || !allowed(d.file) || seen.has(d.file)) continue;
      seen.add(d.file);
      if (seen.size > 24 || out.length >= 4) break;
      if (!implementation.test(d.file) || vendor.test(d.file)) continue;
      const lines = this.search.rows(d);
      if (!lines) continue;
      for (const edge of (d.imports ??= sourceImports(d.file, lines)))
        if (this.resolve(d.file, edge).includes(file)) {
          out.push({ file: d.file, anchor: edge.line, reason: 'Imports ' + file, depth: 1 });
          break;
        }
    }
    return out;
  }
  concepts(query, blocked) {
    const words = new Set([...terms(query)].filter((t) => !filler.has(t) && t.length > 2).map(stem));
    if (!words.size) return [];
    const ids = codeTerms(query).map((s) => s.toLowerCase()),
      scores = new Map(),
      counts = new Map();
    // Rank declaration evidence across files. Rare terms outweigh generic vocabulary.
    for (const doc of this.search.declarations?.candidates(words, ids) ?? this.search.documents) {
      if (blocked.has(doc.file) || !doc.symbols?.length) continue;
      const matches = [];
      for (const symbol of doc.symbols) {
        const matched = symbol.words.filter((w) => words.has(w));
        const exact = ids.includes(symbol.name.toLowerCase());
        if (matched.length || exact) matches.push({ matched, exact, line: symbol.line });
      }
      if (!matches.length) continue;
      scores.set(doc, matches);
      for (const w of new Set(matches.flatMap((m) => m.matched)))
        counts.set(w, (counts.get(w) ?? 0) + 1);
    }
    const n = this.search.documents.length,
      out = [];
    for (const [doc, matches] of scores) {
      const pathStrength = strength(doc.file, [...words]) / 8;
      let score = 0,
        anchor = 1;
      for (const m of matches) {
        const s =
          m.matched.reduce((v, w) => v + Math.log(1 + n / (counts.get(w) || 1)), 0) *
            (m.matched.length > 1 ? 1.5 : 1) +
          (m.exact ? 18 : 0) +
          pathStrength;
        if (s > score) {
          score = s;
          anchor = m.line;
        }
      }
      out.push({ file: doc.file, anchor, score, reason: 'Matching declaration', depth: 1 });
    }
    return out.sort((a, b) => b.score - a.score || a.file.localeCompare(b.file, 'en')).slice(0, 3);
  }
  directory(prefix, allowed, offset = 0) {
    const base = prefix ? prefix + '/' : '',
      entries = new Map();
    for (const [file, doc] of this.docs) {
      if (doc.unreadable || !file.startsWith(base) || !allowed(file)) continue;
      const rest = file.slice(base.length),
        at = rest.indexOf('/'),
        name = at < 0 ? file : base + rest.slice(0, at);
      const k = (at < 0 ? 'f:' : 'd:') + name;
      if (entries.has(k)) entries.get(k).files++;
      else entries.set(k, at < 0 ? { file } : { module: name, files: 1 });
    }
    const all = [...entries.values()].sort(
      (a, b) =>
        Number(!a.module) - Number(!b.module) ||
        (a.module ?? a.file).localeCompare(b.module ?? b.file, 'en'),
    );
    return {
      entries: all.slice(offset, offset + 36),
      nextOffset: offset + 36 < all.length ? offset + 36 : null,
    };
  }
  expand(hits, seeds, query, blocked) {
    const names = new Set([...hits, ...seeds].map((r) => r.file));
    const pool = [];
    for (const [i, h] of [...seeds, ...hits]
      .filter((s) => !blocked.has(s.file))
      .slice(0, 5)
      .entries()) {
      const related = this.neighbors(h.file, query).filter(
        (n) => !names.has(n.file) && !blocked.has(n.file) && implementation.test(n.file),
      );
      for (const n of related.slice(0, 3)) pool.push({ ...n, score: n.score / (1 + i / 6) });
    }
    return pool
      .sort((a, b) => b.score - a.score || a.file.localeCompare(b.file, 'en'))
      .filter((e, i, a) => !a.slice(0, i).some((x) => x.file === e.file))
      .slice(0, 3);
  }
}
