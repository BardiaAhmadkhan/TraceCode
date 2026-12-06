import { DeclarationIndex } from './declaration-index.js';
import { describeModule, firstPartySource } from './module-context.js';
import { maskedText } from '../security/credentials.js';
import { copyWording, quotations } from './request-language.js';
import { findWording, visitWordings, wordingKey, wordingNotes } from './wording-search.js';
import { DatabaseSync } from 'node:sqlite';
import { digest, fileLimit, linesOf, verifiedText, sourceName } from './files.js';
const common = new Set(
  'a an and are as at be been by can change could do does easier file find for from have how i in into is it its look make me my of on or our please project should show so some that the their them there these this to use user want what when where which will with would you your add fix help improve also code screen narrow wide backend logic layout explain tool line figure then before after new used'.split(
    ' ',
  ),
);
const omit =
  /(?:^|\/)(?:[^/]*\.min\.[^/]+|[^/]*lock\.json|yarn\.lock|pnpm-lock\.yaml|[^/]*\.generated\.[^/]+)$/i;
const styles = /\.(?:css|scss|sass|less|html?|tsx|jsx|svelte|vue|astro)$/i;
const server =
  /(?:^|\/)(?:api|server|backend|db|database|migrations?|services?)(?:[./_-]|$)|\.(?:sql|go|rs|java|cs|php)$/i;
function tokens(value) {
  return (
    value
      .replace(/([a-z\d])([A-Z])/g, '$1 $2')
      .toLowerCase()
      .match(/[\p{L}\p{N}]{2,}/gu) ?? []
  )
    .map((t) => (t.length > 4 && t.endsWith('s') && !t.endsWith('ss') ? t.slice(0, -1) : t))
    .filter((t) => !common.has(t));
}

const order = (a, b) => b.score - a.score || a.file.localeCompare(b.file) || a.anchor - b.anchor;
const beforePath = /[\p{L}\p{N}_.@/\\-]/u,
  afterPath = /[\p{L}\p{N}_@/\\-]/u;
const normalize = (v) => v.normalize('NFKC').toLowerCase().replaceAll('\\', '/');
function locations(text, path) {
  const refs = [];
  let at = -1;
  while ((at = text.indexOf(path, at + 1)) >= 0 && refs.length < 12) {
    const before = text[at - 1] ?? '',
      tail = text.slice(at + path.length);
    if (beforePath.test(before) || afterPath.test(tail[0] ?? '') || /^\.[\w-]/.test(tail)) continue;
    const suffix = /^(?::(\d+)(?::(\d+))?|#l(\d+)(?:-l?\d+)?|\s*(?:,\s*|\s+)line\s+(\d+))/i.exec(tail);
    refs.push({
      line: suffix ? Number(suffix[1] ?? suffix[3] ?? suffix[4]) : null,
      column: suffix?.[2] ? Number(suffix[2]) : undefined,
    });
  }
  return refs;
}
function passages(lines, visit) {
  let start = 0,
    length = 0;
  for (let i = 0; i < lines.length; i++) {
    length += lines[i].length + 1;
    if (i - start >= 31 || length >= 4500 || i === lines.length - 1) {
      visit(start, i);
      start = i + 1;
      length = 0;
    }
  }
}
function lineMatch(rows, first, last, terms, literals) {
  let best = -1,
    anchor = first;
  for (let i = first; i <= last; i++) {
    const row = rows[i],
      raw = row.toLowerCase(),
      words = new Set(tokens(row));
    let score = 0;
    for (const t of terms) if (words.has(t)) score += 2;
    for (const literal of literals) if (raw.includes(literal)) score += 8;
    if (score > best) {
      best = score;
      anchor = i;
    }
  }
  return { score: Math.max(0, best), anchor: anchor + 1 };
}
// If the whole positive scope fits every admission limit, every matching row
// is eligible for the rank merge. SQLite can seek a few rowid intervals without
// enumerating global hits. Global BM25 statistics still come from the same FTS table.
function smallRanges(docs, allowed, blocks, limit) {
  if (!docs.length) return null;
  const ids = [];
  for (const doc of docs) {
    if (!allowed(doc)) continue;
    if (ids.length + doc.blocks.length > Math.min(limit, blocks / 8)) return null;
    for (const i of doc.blocks) ids.push(i + 1);
  }
  ids.sort((a, b) => a - b);
  const runs = [];
  for (const id of ids) {
    const tail = runs.at(-1);
    if (tail && tail[1] + 1 === id) tail[1] = id;
    else {
      if (runs.length === 4) return null;
      runs.push([id, id]);
    }
  }
  return runs;
}
export class TaskSearch {
  constructor(snapshot, searchBytes) {
    this.searchBytes = searchBytes;
    this.io = { sharedReads: 0, sharedBytes: 0, diskReads: 0, diskBytes: 0 };
    this.snapshot = snapshot;
    this.documents = [];
    this.names = new Map();
    this.cache = new Map();
    this.wordingCache = new Map();
    this.cacheBytes = 0;
    this.blocks = [];
    this.free = [];
    this.symbolCount = 0;
    this.indexed = 0;
    this.unreadable = 0;
    this.update(snapshot);
  }
  update(snapshot) {
    const prior = new Map(this.documents.map((d) => [d.file, d]));
    const documents = [],
      names = new Map(),
      added = [];
    for (const [file, meta] of snapshot.files) {
      if (!sourceName.test(file) || meta.sqlite || omit.test(file)) continue;
      let doc = prior.get(file);
      if (doc && doc.meta.hash === meta.hash && !doc.unreadable) prior.delete(file);
      else {
        doc = { file, meta, lower: normalize(file), words: new Set(tokens(file)), blocks: [] };
        added.push(doc);
      }
      doc.order = documents.length;
      documents.push(doc);
      const base = doc.lower.split('/').at(-1);
      if (!names.has(base)) names.set(base, []);
      names.get(base).push(doc);
    }
    this.snapshot = snapshot;
    this.documents = documents;
    this.names = names;
    if (this.built && !this.declarations && documents.length >= 48) {
      this.declarations = new DeclarationIndex();
      for (const doc of documents) if (doc.symbols) this.declarations.update(doc, true);
    }
    if (!prior.size && !added.length) return;
    this.wordingCache.clear();
    this.db?.exec('BEGIN');
    try {
      for (const doc of prior.values()) {
        this.declarations?.update(doc, false);
        this.symbolCount -= doc.symbols?.length ?? 0;
        for (const i of doc.blocks) {
          this.remove?.run(i + 1);
          this.dropCode?.run(i + 1);
          this.blocks[i] = null;
          this.free.push(i);
        }
        if (this.built) doc.unreadable ? this.unreadable-- : this.indexed--;
        const cached = this.cache.get(doc.file);
        if (cached) {
          this.cacheBytes -= cached.size;
          this.cache.delete(doc.file);
        }
      }
      if (this.built) for (const doc of added) this.indexDocument(doc);
      this.db?.exec('COMMIT');
    } catch (e) {
      this.resetIndex();
      throw e;
    }
  }
  rows(doc, cache = true) {
    const hit = this.cache.get(doc.file);
    if (hit) {
      this.cache.delete(doc.file);
      this.cache.set(doc.file, hit);
      return hit.rows;
    }
    if (doc.meta.size > fileLimit) return null;
    try {
      const bytes = this.searchBytes?.get(doc.meta.hash);
      const shared = bytes && digest(bytes) === doc.meta.hash;
      const source = shared
        ? new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
        : verifiedText(this.snapshot.root, doc.file, doc.meta.hash);
      if (shared) {
        this.io.sharedReads++;
        this.io.sharedBytes += doc.meta.size;
      } else {
        this.io.diskReads++;
        this.io.diskBytes += doc.meta.size;
      }
      const rows = linesOf(maskedText(source));
      if (cache) {
        while (
          this.cache.size &&
          (this.cacheBytes + doc.meta.size > 6 * 1024 * 1024 || this.cache.size >= 32)
        ) {
          const key = this.cache.keys().next().value;
          this.cacheBytes -= this.cache.get(key).size;
          this.cache.delete(key);
        }
        this.cache.set(doc.file, { rows, size: doc.meta.size });
        this.cacheBytes += doc.meta.size;
      }
      return rows;
    } catch {
      return null;
    }
  }
  index() {
    if (this.built) return;
    if (this.documents.length >= 48) this.declarations = new DeclarationIndex();
    const db = new DatabaseSync(':memory:');
    try {
      db.exec(
        "CREATE VIRTUAL TABLE passage USING fts5(words, content='', contentless_delete=1, detail=full)",
      );
      db.exec('CREATE TABLE implementation(id INTEGER PRIMARY KEY)');
      this.db = db;
    } catch {
      db.close();
    }
    this.insert = this.db?.prepare('INSERT INTO passage(rowid,words) VALUES(?,?)');
    this.remove = this.db?.prepare('DELETE FROM passage WHERE rowid=?');
    this.markCode = this.db?.prepare('INSERT INTO implementation(id) VALUES(?)');
    this.dropCode = this.db?.prepare('DELETE FROM implementation WHERE id=?');
    this.db?.exec('BEGIN');
    try {
      for (const doc of this.documents) this.indexDocument(doc);
      this.db?.exec('COMMIT');
      this.built = true;
    } catch (e) {
      this.resetIndex();
      throw e;
    }
  }
  resetIndex() {
    this.db?.close();
    this.db = null;
    this.declarations = null;
    this.insert = this.remove = this.markCode = this.dropCode = null;
    this.blocks = [];
    this.free = [];
    this.built = false;
    this.symbolCount = 0;
    this.indexed = this.unreadable = 0;
    for (const doc of this.documents) {
      delete doc.symbols;
      doc.blocks = [];
      doc.unreadable = false;
    }
    this.wordingCache.clear();
  }
  indexDocument(doc) {
    const rows = this.rows(doc, false);
    if (!rows) {
      doc.unreadable = true;
      this.unreadable++;
      return;
    }
    this.indexed++;
    doc.symbols = describeModule(doc.file, rows, Math.min(500, Math.max(0, 60000 - this.symbolCount)));
    this.symbolCount += doc.symbols.length;
    this.declarations?.update(doc, true);
    const code = firstPartySource(doc.file);
    passages(rows, (first, last) => {
      const words = new Set(tokens(rows.slice(first, last + 1).join('\n')));
      let hasWording = false;
      visitWordings(doc, rows, first, last, (value) => {
        words.add(wordingKey(value));
        hasWording = true;
      });
      if (hasWording) for (const word of doc.words) words.add('tcpath' + word);
      if (!words.size) return;
      const i = this.free.pop() ?? this.blocks.length;
      this.blocks[i] = { doc, first, last, ...(!this.insert && { words }) };
      doc.blocks.push(i);
      if (code) this.markCode?.run(i + 1);
      this.insert?.run(i + 1, [...words].join(' '));
    });
  }
  implementationHints(task, intent, skip, anchors) {
    const previousNotes = this.notes,
      previousChoice = this.wordingChoice;
    try {
      const parts = task
        .split(/\s+(?:and|as well as|while|whereas)\s+|[;:]/i)
        .map((s) => s.trim())
        .filter((s) => s.length >= 18 && tokens(s).length >= 2);
      const queries = parts.length > 1 ? parts.slice(0, 2) : [task];
      return queries.flatMap((q) => this.find(q, intent, skip, anchors, false, skip, true).slice(0, 2));
    } finally {
      this.notes = previousNotes;
      this.wordingChoice = previousChoice;
    }
  }
  find(
    task,
    intent,
    exclude,
    anchorFiles,
    explicitOnly = false,
    rejected,
    codeOnly = false,
    noteExclusions = exclude,
  ) {
    this.notes = [];
    this.wordingChoice = null;
    const { searchText, current, focused, everywhere } = copyWording(task);
    const query = normalize(searchText).replaceAll(
        normalize(this.snapshot.origin ?? this.snapshot.root) + '/',
        './',
      ),
      terms = [...new Set(tokens(searchText))].slice(0, 32),
      quoted = quotations(searchText)
        .map((q) => q.value.toLowerCase())
        .filter((q) => q.length >= 2 && q.length <= 160),
      identifiers = Array.from(
        searchText.matchAll(/\b(?:[A-Za-z_]\w*_[A-Za-z0-9_]*|[a-z]\w*[A-Z]\w*)\b/g),
        (m) => m[0].toLowerCase(),
      ),
      literals = [...new Set([...quoted, ...identifiers])].slice(0, 20);
    const wordingMatch = (named) =>
      findWording(this, current, terms, {
        excluded: exclude,
        anchors: anchorFiles,
        tokenize: tokens,
        everywhere,
        named,
      });
    const direct = [],
      ambiguous = new Set(),
      ambiguousDocs = [];
    let mentioned = false;
    for (const [base, docs] of codeOnly ? [] : this.names) {
      if (!query.includes(base)) continue;
      const bare = locations(query, base);
      let exact = false;
      for (const doc of docs) {
        const specified = locations(query, './' + doc.lower);
        if (doc.lower.includes('/')) specified.push(...locations(query, doc.lower));
        const refs = specified.length ? specified : docs.length === 1 ? bare : [];
        if (!refs.length) continue;
        exact = true;
        mentioned = true;
        if (exclude.has(doc.file)) continue;
        const rows = this.rows(doc);
        if (!rows) {
          if (!noteExclusions.has(doc.file))
            this.notes.push(
              'The named file could not be read within the supported source limit: ' + doc.file + '.',
            );
          continue;
        }
        const kept = new Set();
        let namedWording;
        for (const loc of refs) {
          if (anchorFiles.has(doc.file) && loc.line === null) continue;
          if (
            loc.line !== null &&
            (!Number.isSafeInteger(loc.line) || loc.line < 1 || loc.line > rows.length)
          ) {
            if (!noteExclusions.has(doc.file))
              this.notes.push(
                doc.file +
                  ' has ' +
                  rows.length +
                  ' captured lines. The requested line ' +
                  loc.line +
                  ' is outside that range.',
              );
            continue;
          }
          if (
            loc.column !== undefined &&
            (!Number.isSafeInteger(loc.column) ||
              loc.column < 1 ||
              loc.column > rows[loc.line - 1].length + 1)
          ) {
            if (!noteExclusions.has(doc.file))
              this.notes.push('The requested column is outside ' + doc.file + ':' + loc.line + '.');
            continue;
          }
          if (loc.line === null && current) {
            namedWording ??= wordingMatch(doc);
            if (namedWording.hits.length) {
              for (const note of wordingNotes(namedWording))
                if (!this.notes.includes(note)) this.notes.push(note);
              for (const h of namedWording.hits) {
                const key = h.anchor + ':' + h.column;
                if (!kept.has(key)) direct.push({ ...h, score: 1000, reason: 'Named in request' });
                kept.add(key);
              }
              continue;
            }
          }
          const anchor = loc.line ?? lineMatch(rows, 0, rows.length - 1, terms, literals).anchor,
            key = anchor + ':' + (loc.column ?? 0);
          if (!kept.has(key))
            direct.push({
              file: doc.file,
              anchor,
              column: loc.column,
              score: 1000,
              reason: 'Named in request',
            });
          kept.add(key);
        }
      }
      if (!exact && bare.length && docs.length > 1) {
        mentioned = true;
        for (const d of docs)
          if (!ambiguous.has(d.file)) {
            ambiguous.add(d.file);
            ambiguousDocs.push(d);
          }
        const visible = docs.filter((d) => !noteExclusions.has(d.file));
        if (visible.length > 1)
          this.notes.push(
            'Several files are named ' +
              base +
              ': ' +
              visible
                .slice(0, 6)
                .map((d) => d.file)
                .join(', ') +
              '.',
          );
      }
    }
    if (direct.length || (mentioned && !ambiguous.size)) {
      if (direct.length > 12) this.notes.push('The first 12 explicit file references are included.');
      return direct.slice(0, 12);
    }
    if (explicitOnly || (!terms.length && !current)) return [];
    // A person can name an alternative directly above. Their choice suppresses
    // incidental text matches here. Actual imports are resolved by the source engine.
    if (rejected?.size) exclude = new Set([...exclude, ...rejected]);
    this.index();
    let wordingHits = [];
    if (!codeOnly && current && !ambiguous.size) {
      const match = wordingMatch();
      this.notes.push(...wordingNotes(match));
      if (focused && match.choices) this.wordingChoice = { wording: current, options: match.choices };
      wordingHits = match.hits;
      if (focused && (wordingHits.length || match.anchored)) return wordingHits;
      if (!wordingHits.length && !match.anchored)
        this.notes.push(
          'The exact wording was not located in the searched source. Text matches below are suggestions.',
        );
    }
    if (!terms.length) return wordingHits;
    const queries = [
      ...new Set([
        ...literals
          .map((l) => [...new Set(tokens(l))].slice(0, 12))
          .filter((a) => a.length)
          .map((a) => a.map((t) => '"' + t + '"').join(' AND ')),
        terms.map((t) => '"' + t + '"').join(' OR '),
      ]),
    ];
    // Let FTS stream matches in rank order. An IN-list of implementation rowids
    // makes SQLite probe the entire index once per row and sort the hits again.
    const allowed = (d) =>
      (!codeOnly || firstPartySource(d.file)) &&
      !exclude.has(d.file) &&
      !anchorFiles.has(d.file) &&
      (!ambiguous.size || ambiguous.has(d.file));
    const scoped = exclude.size > 0 || anchorFiles.size > 0 || ambiguous.size > 0;
    const ranges =
      this.db &&
      smallRanges(ambiguousDocs, allowed, this.blocks.length, queries.length === 1 ? 384 : 48);
    const lookup = this.db?.prepare(
      'SELECT rowid,rank FROM passage WHERE passage MATCH ? ' +
        (codeOnly ? 'AND EXISTS (SELECT 1 FROM implementation WHERE id=passage.rowid) ' : '') +
        (ranges ? 'AND rowid BETWEEN ? AND ?' : 'ORDER BY rank LIMIT ?'),
    );
    const matched = new Map();
    if (lookup)
      for (const [i, query] of queries.entries()) {
        const limit = i === queries.length - 1 ? 384 : 48;
        if (ranges) {
          for (const [first, last] of ranges)
            for (const row of lookup.iterate(query, first, last))
              if (!matched.has(row.rowid) || matched.get(row.rowid).rank > row.rank)
                matched.set(row.rowid, row);
          continue;
        }
        let accepted = 0;
        for (const row of lookup.iterate(query, scoped ? -1 : limit)) {
          if (scoped && !allowed(this.blocks[Number(row.rowid) - 1].doc)) continue;
          if (!matched.has(row.rowid) || matched.get(row.rowid).rank > row.rank)
            matched.set(row.rowid, row);
          if (++accepted === limit) break;
        }
      }
    const matches = lookup
      ? [...matched.values()]
      : this.blocks
          .map((b, i) => ({ rowid: i + 1, rank: -terms.filter((t) => b?.words.has(t)).length }))
          .filter((h) => h.rank < 0 && allowed(this.blocks[h.rowid - 1].doc))
          .sort((a, b) => a.rank - b.rank)
          .slice(0, 384);
    const hits = new Map();
    function consider(doc, score, anchor) {
      const prev = hits.get(doc.file);
      if (!prev || prev.score < score)
        hits.set(doc.file, {
          file: doc.file,
          score,
          anchor,
          reason: ambiguous.has(doc.file)
            ? 'Possible basename match'
            : 'Request text match · ' + terms.slice(0, 4).join(', '),
        });
    }
    const weight = (d) =>
      ((intent === 'visual' && styles.test(d.lower)) ||
      (['backend', 'diagnose'].includes(intent) && server.test(d.lower))
        ? 1.25
        : 1) * (/(?:^|\/)(?:docs?|examples?)\/|\.md$/i.test(d.file) ? 0.6 : 1);
    for (const doc of this.documents) {
      if (!allowed(doc)) continue;
      const count = terms.filter((t) => doc.words.has(t)).length;
      if (count || ambiguous.has(doc.file)) consider(doc, weight(doc) * (count * 2 + 0.1), 1);
    }
    // Once a rare term identifies a passage, rescanning hundreds of files that
    // match only a common word adds I/O and gives that word undue influence.
    const candidates = matches
      .filter((h) => allowed(this.blocks[Number(h.rowid) - 1].doc))
      .sort((a, b) => a.rank - b.rank || a.rowid - b.rowid);
    const bestRank = candidates[0]?.rank ?? 0;
    for (const h of candidates.slice(0, 96)) {
      if (h.rank > bestRank * 0.04) break;
      const block = this.blocks[Number(h.rowid) - 1],
        doc = block.doc;
      const rows = this.rows(doc);
      if (!rows) continue;
      const line = lineMatch(rows, block.first, block.last, terms, literals);
      const namedWords = terms.filter((t) => doc.words.has(t)).length;
      consider(
        doc,
        weight(doc) * (Math.log1p(Math.max(0, -h.rank)) * 3 + line.score + namedWords * 2),
        line.anchor,
      );
    }
    const ranked = [...hits.values()].sort(order);
    const suggested = ranked.slice(0, 3).filter((h) => h.score >= ranked[0].score * 0.42);
    return [
      ...wordingHits,
      ...suggested.filter((h) => !wordingHits.some((w) => w.file === h.file)),
    ].slice(0, 6);
  }
  coverage() {
    return { paths: this.documents.length, contents: this.indexed };
  }
}
