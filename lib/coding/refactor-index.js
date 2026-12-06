import { renamedOwners, bindingConflict } from './renamed-owners.js';
import { precedingHeading } from './wording-search.js';
import path from 'node:path';
import { lstatSync } from 'node:fs';
import { fileLimit, sourceName, revisionText } from './files.js';
import { projectPath } from './project-path.js';
import { TextLines } from './line-edits.js';
import { lineAt } from './literal-search.js';
import { sourceOwners } from './source-identity.js';

// Only changed files can lose or gain a piece of source. Partition those files by
// language and role so an example, test or generated copy cannot claim a product edit.
export function relocationGroup(file) {
  if (!sourceName.test(file)) return null;
  try {
    projectPath(file);
  } catch {
    return null;
  }
  if (
    /(?:^|\/)(?:node_modules|vendor|dist|build|coverage|generated|__generated__)(?:\/|$)|\.(?:min|generated)\./i.test(
      file,
    )
  )
    return null;
  const role =
    /(?:^|\/)(?:__tests__|tests?|specs?|fixtures?|__fixtures__)(?:\/|$)|\.(?:spec|test)\./i.test(file)
      ? 'test'
      : /(?:^|\/)(?:docs?|examples?|samples?|demos?)(?:\/|$)/i.test(file)
        ? 'example'
        : 'project';
  const ext = path.posix.extname(file).toLowerCase();
  const language = /^\.[cm]?[jt]sx?$/.test(ext)
    ? 'script'
    : /^\.html?$/.test(ext)
      ? 'html'
      : /^\.(?:c|h|cc|cpp|cxx|hpp)$/.test(ext)
        ? 'c-family'
        : ext || path.posix.basename(file);
  return role + '/' + language;
}

const informative = (row) =>
  row.length >= 12 &&
  row.length <= 2048 &&
  /[\p{L}_]{3}/u.test(row) &&
  (/[\p{Ll}\d]\p{Lu}|[\p{L}\d]_[\p{L}]/u.test(row) ||
    (row.match(/[\p{L}_][\p{L}\p{N}_]*/gu) ?? []).length >= 2);
const indexLimit = { versions: 96, bytes: 8 * 1024 * 1024, rows: 100000, postings: 64 };
const structured = (file) => /\.(?:html?|[cm]?[jt]sx?|css|py)$/i.test(file);

function addPosting(index, key, point) {
  const list = index.get(key);
  if (list === null) return;
  if (!list) index.set(key, [point]);
  else if (list.length === indexLimit.postings) index.set(key, null);
  else list.push(point);
}
function document(view, file, postings) {
  const { hash } = view.files.get(file);
  const doc = new TextLines(revisionText(view, file, hash)),
    rows = [];
  if (doc.count > indexLimit.rows) return null;
  const record = { file, hash, doc, rows, owners: sourceOwners(file, doc.text) };
  for (let i = 0; i < doc.count; i++) {
    const row = doc.line(i).trim();
    rows.push(row);
    if (informative(row)) addPosting(postings, row, { record, i });
  }
  return record;
}
function linePoint(doc, offset) {
  const start = lineAt(doc, offset);
  return { line: start + 1, column: offset - doc.starts[start] + 1 };
}
function ownerLines(record, owner) {
  // Keep this within the selected owner. Excluding its declaration line ensures that
  // matching the name a second time cannot count as independent evidence.
  const text = record.doc.text.slice(owner.from, Math.min(owner.to, owner.from + 32768));
  return new Set(
    text
      .split(/\r\n|[\r\n\u2028\u2029]/)
      .slice(1, 257)
      .map((s) => s.trim())
      .filter((s) => informative(s) && !/^(?:\/\/|#|\/\*|\*|<!--|--)/.test(s)),
  );
}
function corroborated(group, before, owner, after, other, sameObject, wholeMove) {
  if (sameObject) return true;
  if (
    owner.parent?.key &&
    owner.parent.key === other.parent?.key &&
    before.owners.keys.get(owner.parent.key) === owner.parent &&
    after.owners.keys.get(owner.parent.key) === other.parent
  )
    return true;
  if (owner.hints?.some((v) => other.hints?.includes(v))) return true;
  const oldLines = ownerLines(before, owner);
  for (const line of ownerLines(after, other))
    if (
      oldLines.has(line) &&
      group.oldRows.get(line)?.length === 1 &&
      group.newRows.get(line)?.length === 1
    )
      return true;
  if (wholeMove) {
    // Independent declarations surviving a whole-file move can identify a module
    // even when an editor used copy-and-delete and rewrote the selected declaration.
    const peers = [];
    let checked = 0;
    for (const [key, oldPeer] of before.owners.keys) {
      if (++checked > 128) break;
      const newPeer = after.owners.keys.get(key);
      if (
        !oldPeer ||
        !newPeer ||
        (oldPeer.from < owner.to && owner.from < oldPeer.to) ||
        (newPeer.from < other.to && other.from < newPeer.to)
      )
        continue;
      if (
        [...group.before.values()].filter((d) => d.owners?.keys.has(key)).length !== 1 ||
        [...group.after.values()].filter((d) => d.owners?.keys.has(key)).length !== 1
      )
        continue;
      if (
        peers.some(
          ([a, b]) =>
            (oldPeer.from < a.to && a.from < oldPeer.to) ||
            (newPeer.from < b.to && b.from < newPeer.to),
        )
      )
        continue;
      peers.push([oldPeer, newPeer]);
      if (peers.length === 2) return true;
    }
  }
  return false;
}
const visiblePoint = (record, point) => {
  let label;
  if (/\.html?$/i.test(record.file)) {
    const first = Math.max(0, point.line - 33);
    const rows = Array.from({ length: point.line - first }, (_, i) => record.doc.line(first + i));
    label = precedingHeading(rows, { anchor: rows.length, column: point.column ?? 1 }) ?? undefined;
  }
  return { file: record.file, hash: record.hash, ...point, ...(label && { label }) };
};
function uniquePoint(points) {
  const map = new Map();
  for (const p of points) map.set(JSON.stringify([p.file, p.line, p.column]), p);
  return [...map.values()];
}
function occurrences(record, row, from, to, side) {
  // A rare row narrows the candidates. Compare every row of the window in full before
  // accepting a position. Saturated postings cannot establish bilateral uniqueness.
  let pivot, locations;
  for (let i = from; i <= to; i++) {
    const key = record.rows[i];
    if (!informative(key)) continue;
    const list = side.get(key);
    if (list === undefined) return [];
    if (list && (!locations || list.length < locations.length)) {
      pivot = i;
      locations = list;
    }
  }
  if (!locations) return null;
  const matches = [];
  for (const hit of locations) {
    const first = hit.i - (pivot - from);
    if (first < 0 || first + to - from >= hit.record.rows.length) continue;
    let equal = true;
    for (let j = from; j <= to; j++)
      if (hit.record.rows[first + j - from] !== record.rows[j]) {
        equal = false;
        break;
      }
    if (equal) matches.push({ record: hit.record, row: first + row - from });
  }
  return matches;
}

// Build a bounded index on the first unsuccessful local match. Each working inventory
// generation owns its index. Unchanged project files consume no parsing or posting budget.
export class RefactorIndex {
  constructor(capture, current) {
    this.capture = capture;
    this.current = current;
    this.groups = new Map();
    this.results = new Map();
  }
  group(key) {
    if (!key || this.current.partial || this.capture.partial) return null;
    if (this.groups.has(key)) {
      const group = this.groups.get(key);
      this.groups.delete(key);
      this.groups.set(key, group);
      return group;
    }
    this.groups.set(key, null);
    if ([...(this.current.unexamined ?? [])].some((f) => relocationGroup(f) === key)) return null;
    const old = this.capture,
      live = this.current;
    if (!this.changes) {
      this.changes = new Map();
      for (const file of new Set([...old.files.keys(), ...live.files.keys()])) {
        if (old.files.get(file)?.hash === live.files.get(file)?.hash) continue;
        const family = relocationGroup(file);
        if (!family) continue;
        if (!this.changes.has(family)) this.changes.set(family, []);
        this.changes.get(family).push(file);
      }
    }
    const files = this.changes.get(key) ?? [];
    if (!files.length || files.length > indexLimit.versions) return null;
    const group = {
      before: new Map(),
      after: new Map(),
      oldRows: new Map(),
      newRows: new Map(),
      structureComplete: true,
    };
    let bytes = 0,
      versions = 0,
      rows = 0;
    try {
      for (const file of files) {
        // A path that was replaced by a link, special file or excluded folder never
        // counts as the disappearance of an authored declaration.
        if (!live.files.has(file) && lstatSync(path.join(live.origin, file), { throwIfNoEntry: false }))
          continue;
        for (const [view, docs, index] of [
          [old, group.before, group.oldRows],
          [live, group.after, group.newRows],
        ]) {
          const meta = view.files.get(file);
          if (!meta || meta.sqlite) continue;
          if (
            ++versions > indexLimit.versions ||
            meta.size > fileLimit ||
            (bytes += meta.size) > indexLimit.bytes
          )
            return null;
          const d = document(view, file, index);
          if (!d || (rows += d.doc.count) > indexLimit.rows) return null;
          docs.set(file, d);
          if (structured(file) && !d.owners) group.structureComplete = false;
        }
      }
    } catch {
      this.transient = true;
      return null;
    }
    // A few small languages should fit together. Budget retained text and rows,
    // rather than evicting a whole-language index after a fixed number of lookups.
    group.bytes = bytes;
    group.rowCount = rows;
    let retainedBytes = bytes,
      retainedRows = rows;
    for (const other of this.groups.values()) {
      retainedBytes += other?.bytes ?? 0;
      retainedRows += other?.rowCount ?? 0;
    }
    for (const [name, other] of this.groups) {
      if (retainedBytes <= 2 * indexLimit.bytes && retainedRows <= 2 * indexLimit.rows) break;
      if (!other) continue;
      this.groups.delete(name);
      retainedBytes -= other.bytes;
      retainedRows -= other.rowCount;
    }
    this.groups.set(key, group);
    return group;
  }
  locate(seed) {
    const key = JSON.stringify([seed.file, seed.anchor, seed.column ?? null]);
    if (this.results.has(key)) return this.results.get(key);
    const value = this.find(seed);
    if (this.results.size >= 512) this.results.delete(this.results.keys().next().value);
    this.results.set(key, value);
    return value;
  }
  find(seed) {
    const group = this.group(relocationGroup(seed.file)),
      before = group?.before.get(seed.file);
    const row = seed.anchor - 1;
    if (!before || !Number.isSafeInteger(row) || row < 0 || row >= before.doc.count) return null;
    const oldLine = before.doc.line(row),
      col = seed.column ?? Math.max(1, oldLine.search(/\S/) + 1);
    if (!Number.isSafeInteger(col) || col < 1 || col > oldLine.length + 1) return null;
    if (structured(seed.file) && !group.structureComplete) return null;
    const offset = before.doc.starts[row] + col - 1,
      owner = before.owners?.at(offset);
    if (owner?.key) return this.namedDestination(group, before, owner, seed, row, oldLine);
    return blockDestination(group, before, seed, row, col, oldLine, offset);
  }
  namedDestination(group, before, owner, seed, row, oldLine) {
    if (
      !seed.column &&
      before.owners.at(before.doc.starts[row] + Math.max(0, oldLine.trimEnd().length - 1)) !== owner
    )
      return null;
    const remains = group.after.get(seed.file)?.owners?.keys;
    if (
      before.owners.keys.get(owner.key) !== owner ||
      (remains?.has(owner.key) && !bindingConflict(owner, remains.get(owner.key)))
    )
      return null;
    const losses = [...group.before.values()].filter(
      (d) =>
        d.owners?.keys.has(owner.key) &&
        (!group.after.get(d.file)?.owners?.keys.has(owner.key) ||
          bindingConflict(
            d.owners.keys.get(owner.key),
            group.after.get(d.file)?.owners?.keys.get(owner.key),
          )),
    );
    const gains = [...group.after.values()].filter(
      (d) =>
        d.owners?.keys.has(owner.key) &&
        (!group.before.get(d.file)?.owners?.keys.has(owner.key) ||
          bindingConflict(
            group.before.get(d.file)?.owners?.keys.get(owner.key),
            d.owners.keys.get(owner.key),
          )) &&
        !bindingConflict(owner, d.owners.keys.get(owner.key)),
    );
    if (!gains.length) {
      const renamed = renamedOwners(group, owner);
      if (renamed?.matches)
        return {
          options: renamed.matches.map(({ doc, owner: o }) =>
            visiblePoint(doc, linePoint(doc.doc, o.entry)),
          ),
        };
      return renamed;
    }
    if (losses.length !== 1 || gains.length > 4 || gains.some((d) => !d.owners.keys.get(owner.key)))
      return null;
    const options = gains.map((d) =>
      visiblePoint(d, linePoint(d.doc, d.owners.keys.get(owner.key).entry)),
    );
    if (gains.length === 1) {
      const after = gains[0],
        other = after.owners.keys.get(owner.key);
      const object = this.capture.objectIds?.get(seed.file);
      const sameObject =
        object &&
        !this.current.files.has(seed.file) &&
        !this.capture.files.has(after.file) &&
        this.current.objectIds?.get(after.file) === object;
      if (
        corroborated(
          group,
          before,
          owner,
          after,
          other,
          sameObject,
          !this.current.files.has(seed.file) && !this.capture.files.has(after.file),
        )
      )
        return { destination: after.file };
    }
    return { options };
  }
}

function blockDestination(group, before, seed, row, col, oldLine, offset) {
  // An unkeyed child inside a named control cannot be identified by its parent's
  // key alone. Generic block mapping requires an individually verified source window.
  const nearest = before.owners?.at(offset, true);
  const results = [];
  let ambiguous = false;
  for (let lo = Math.max(0, row - 4); lo <= row; lo++)
    for (let hi = row; hi <= Math.min(before.doc.count - 1, row + 4); hi++) {
      if (hi - lo < 2 || hi - lo > 6) continue;
      const evidence = new Set(before.rows.slice(lo, hi + 1).filter(informative));
      if (evidence.size < 3) continue;
      const originals = occurrences(before, row, lo, hi, group.oldRows);
      if (originals?.length !== 1 || originals[0].record !== before || originals[0].row !== row)
        continue;
      const matches = occurrences(before, row, lo, hi, group.newRows);
      if (!matches) continue;
      if (matches.some((m) => m.record.file === seed.file)) return null;
      if (matches.length > 4) return null;
      if (matches.length > 1) ambiguous = true;
      for (const { record, row: next } of matches) {
        const newLine = record.doc.line(next),
          oldIndent = oldLine.length - oldLine.trimStart().length,
          newIndent = newLine.length - newLine.trimStart().length;
        if (
          seed.column &&
          oldLine !== newLine &&
          (col <= oldIndent || col > oldIndent + before.rows[row].length)
        )
          continue;
        const column = seed.column
          ? oldLine === newLine
            ? col
            : col - oldIndent + newIndent
          : undefined;
        const targetOwner = record.owners?.at(
          record.doc.starts[next] + (column ?? newIndent + 1) - 1,
          true,
        );
        if ((nearest?.key ?? null) !== (targetOwner?.key ?? null)) continue;
        results.push(visiblePoint(record, { line: next + 1, ...(column && { column }) }));
      }
    }
  const options = uniquePoint(results);
  if (options.length === 1 && !ambiguous) return { point: options[0] };
  return options.length && options.length <= 4 ? { options } : null;
}
