import { bindingConflict } from './renamed-owners.js';
import { RefactorIndex, relocationGroup } from './refactor-index.js';
import path from 'node:path';
import { lstatSync } from 'node:fs';
import { alignLines } from './line-alignment.js';
import { TextLines } from './line-edits.js';
import { lineAt } from './literal-search.js';
import { verifiedText, revisionText } from './files.js';
import { sourceOwners } from './source-identity.js';
import { splitCharacter } from './source-windows.js';

function strongNeighbor(before, after, row, next) {
  for (const distance of [-2, -1, 1, 2]) {
    const old = row + distance,
      live = next + distance;
    if (old < 0 || old >= before.count || live < 0 || live >= after.count) continue;
    const line = before.line(old);
    if (line.trim().length >= 12 && /[\p{L}_]{3}/u.test(line) && line === after.line(live)) return true;
  }
  return false;
}
function currentSeed(seed, file, location, method) {
  const { first, last, trace, spanId, terminal, linkedTrace, ...rest } = seed;
  return {
    ...rest,
    file,
    ...location,
    reason: ['line', 'context', 'excerpt'].includes(method)
      ? 'Matched line in current source'
      : 'Matched current ' + method,
  };
}
function position(doc, offset) {
  const lo = lineAt(doc, offset);
  return { anchor: lo + 1, column: offset - doc.starts[lo] + 1 };
}

// A moved block can fall outside every monotone file alignment. Match a complete,
// unchanged neighborhood in both revisions and confirm the exact rows after lookup.
function neighborhood(before, after, at) {
  if (before.count > 100000 || after.count > 100000) return null;
  const start = Math.max(0, at - 3),
    end = Math.min(before.count, at + 4);
  const rows = Array.from({ length: end - start }, (_, i) => before.line(start + i));
  if (rows.filter((row) => /[\p{L}\p{N}_]{3}/u.test(row)).length < 3) return null;
  const pivot = rows.reduce((best, row, i) => (row.length > rows[best].length ? i : best), 0);
  function unique(doc) {
    let found = -1;
    for (let i = pivot; i <= doc.count - rows.length + pivot; i++) {
      if (doc.line(i) !== rows[pivot]) continue;
      const first = i - pivot;
      if (!rows.every((row, j) => doc.line(first + j) === row)) continue;
      if (found >= 0) return -1;
      found = first;
    }
    return found;
  }
  if (unique(before) !== start) return null;
  const live = unique(after);
  return live < 0 ? null : live + (at - start);
}

// This maps evidence for a new request. Immutable packets and edit permissions
// keep their original digests. A declaration match never certifies an old statement.
export class SourceContinuity {
  constructor(capture, current, refactors = new RefactorIndex(capture, current), pins) {
    this.pins = pins;
    this.refactors = refactors;
    this.capture = capture;
    this.current = current;
    this.pairs = new Map();
    this.moves = new Map();
    this.analyzedBytes = 0;
    this.analyzedFiles = 0;
    if (
      !capture.partial &&
      !current.partial &&
      [...capture.files.keys()].some((f) => !current.files.has(f))
    ) {
      const unique = (files) => {
        const map = new Map();
        for (const [name, meta] of files)
          if (meta.hash) map.set(meta.hash, map.has(meta.hash) ? null : name);
        return map;
      };
      const oldNames = unique(capture.files),
        newNames = unique(current.files);
      for (const [hash, from] of oldNames) {
        const to = newNames.get(hash);
        if (
          from &&
          to &&
          from !== to &&
          relocationGroup(from) &&
          relocationGroup(from) === relocationGroup(to) &&
          !current.files.has(from) &&
          !capture.files.has(to)
        ) {
          try {
            if (!lstatSync(path.join(current.root, from), { throwIfNoEntry: false }))
              this.moves.set(from, to);
          } catch {
            /* No proven move. */
          }
        }
      }
    }
  }
  // A verified intermediate file may be physically moved while its former path is
  // repopulated. Identify that file first, then independently establish the selected
  // position within it. A file identity by itself cannot identify a changed routine.
  followObject(seed) {
    const object = this.capture.objectIds?.get(seed.file),
      family = relocationGroup(seed.file);
    if (
      !object ||
      !family ||
      this.capture.partial ||
      this.current.partial ||
      this.current.files.has(seed.file)
    )
      return null;
    if (!this.objects) {
      this.objects = new Map();
      for (const [file, id] of this.current.objectIds ?? [])
        this.objects.set(id, this.objects.has(id) ? null : file);
    }
    const file = this.objects.get(object);
    if (!file || this.capture.files.has(file) || family !== relocationGroup(file)) return null;
    const direct = this.inFile(seed, file);
    if (direct && !direct.isolatedLine) return { ...direct, followedObject: true };
    const key = JSON.stringify([seed.file, file]);
    this.objectPairs ??= new Map();
    if (!this.objectPairs.has(key)) {
      if (this.objectPairs.size >= 16) return null;
      const before = {
        ...this.capture,
        files: new Map([[seed.file, this.capture.files.get(seed.file)]]),
      };
      const after = { ...this.current, files: new Map([[file, this.current.files.get(file)]]) };
      this.objectPairs.set(key, new RefactorIndex(before, after));
    }
    const match = this.objectPairs.get(key).locate(seed);
    if (match?.destination === file && match.renamedKey) {
      const verified = this.inFile(seed, file, match.renamedKey);
      if (verified) return { ...verified, followedObject: true };
    }
    if (match?.point?.file === file)
      return {
        seed: currentSeed(
          seed,
          file,
          { anchor: match.point.line, column: match.point.column },
          'context',
        ),
        method: 'context',
        followedObject: true,
      };
    return null;
  }
  map(seed, onOptions) {
    if (seed.wholeFile) {
      if (!this.current.files.has(seed.file))
        throw Error(
          'The selected file ' +
            seed.file +
            ' is no longer available as readable project text. Remove it or choose its current file.',
        );
      return { seed };
    }
    const here = this.current.files.has(seed.file),
      moved = this.moves.get(seed.file);
    const direct = here ? this.inFile(seed, seed.file) : null;
    if (seed.workingHash || (direct && !direct.isolatedLine)) return direct;
    // A lone return statement may survive under a different routine. Check
    // whether the stronger, surrounding block moved elsewhere before reusing it.
    const result = this.refactors.locate(seed);
    if (result?.options?.length > 1 || (result?.options?.length && !moved)) {
      onOptions?.(result.options);
      return null;
    }
    if (moved) return this.inFile(seed, moved);
    if (result?.destination) return this.inFile(seed, result.destination, result.renamedKey);
    if (result?.point) {
      const { file, line, column } = result.point;
      return { seed: currentSeed(seed, file, { anchor: line, column }, 'context'), method: 'context' };
    }
    return direct?.lostContext ? null : direct;
  }
  inFile(seed, file, renamedKey) {
    const pin = this.pins?.get(seed.choiceId);
    const bound =
      pin &&
      pin.file === seed.file &&
      pin.hash === seed.workingHash &&
      pin.line === seed.anchor &&
      pin.column === seed.column;
    const old = bound ? { hash: pin.hash, size: pin.bytes } : this.capture.files.get(seed.file),
      live = this.current.files.get(file);
    if (!live) return null;
    if (seed.workingHash) {
      if (file !== seed.file) return null;
      if (seed.workingHash === live.hash) return { seed };
      if (!bound) return null;
    }
    if (!old) return null;
    if (old.hash === live.hash) {
      if (file === seed.file) return { seed };
      const { trace, spanId, terminal, linkedTrace, ...rest } = seed;
      return {
        seed: { ...rest, file, reason: 'Moved source with identical contents' },
        method: 'moved',
      };
    }
    const pairKey = JSON.stringify([seed.file, old.hash, file]);
    let pair = this.pairs.get(pairKey);
    if (pair === undefined) {
      if (++this.analyzedFiles > 48 || this.analyzedBytes + old.size + live.size > 16 * 1024 * 1024)
        return null;
      this.analyzedBytes += old.size + live.size;
      if (this.pairs.size >= 6) this.pairs.delete(this.pairs.keys().next().value);
      pair = null;
      try {
        const before = new TextLines(
          bound ? pin.text : revisionText(this.capture, seed.file, old.hash),
        );
        const after = new TextLines(verifiedText(this.current.root, file, live.hash));
        let line;
        try {
          line = alignLines(before, after);
        } catch {
          /* Structural identity is independent of edit distance. */
        }
        pair = {
          before,
          after,
          line,
          oldOwners: sourceOwners(file, before.text),
          newOwners: sourceOwners(file, after.text),
        };
      } catch {
        /* A concurrently changing revision cannot supply source. */
      }
      this.pairs.set(pairKey, pair);
    }
    if (!pair) return null;
    const { before, after, line, oldOwners, newOwners } = pair;
    const row = seed.anchor - 1;
    if (!Number.isSafeInteger(row) || row < 0 || row >= before.count) return null;
    const col = seed.column ?? Math.max(1, before.line(row).search(/\S/) + 1);
    if (col < 1 || col > before.line(row).length + 1) return null;
    const oldOffset = before.starts[row] + col - 1;
    const owner = oldOwners?.at(oldOffset),
      named = oldOwners?.at(oldOffset, true);
    const newKey = renamedKey ?? owner?.key;
    const counterpart =
      owner?.key && oldOwners.keys.get(owner.key) === owner && newOwners?.keys.get(newKey);
    if (bindingConflict(owner, counterpart)) return null;
    const namedKey = owner === named ? newKey : named?.key;
    let location, method;
    try {
      const mapped = line(row);
      const offset = after.starts[mapped] + col - 1,
        at = newOwners?.at(offset),
        namedNow = newOwners?.at(offset, true);
      const sameContext = named
        ? oldOwners.keys.get(named.key) === named &&
          newOwners?.keys.get(namedKey) === namedNow &&
          !!namedNow
        : !namedNow;
      if (sameContext && (owner?.key ? at === counterpart && !!counterpart : !at?.key)) {
        location = { anchor: mapped + 1, column: seed.column };
        method = 'line';
      }
    } catch {
      /* A changed or ambiguous line needs a more specific owner. */
    }
    // Preserve the actual column when an edit elsewhere on a long line shifts the item.
    // The witness stays inside the original element or declaration and must occur once
    // in each revision. Duplicate captions cannot acquire identity from a neighboring item.
    if (
      !location &&
      seed.column &&
      before.line(row).length >= 96 &&
      (pair.columnProbes ?? 0) < 64 &&
      !splitCharacter(before.text, oldOffset)
    ) {
      pair.columnProbes = (pair.columnProbes ?? 0) + 1;
      let first = Math.max(before.starts[row], owner?.from ?? 0, oldOffset - 48);
      let end = Math.min(before.end(row), owner?.to ?? before.text.length, oldOffset + 64);
      if (splitCharacter(before.text, first)) first++;
      if (splitCharacter(before.text, end)) end--;
      const witness = before.text.slice(first, end);
      if (
        oldOffset < end &&
        witness.length >= 12 &&
        /[a-z0-9_]{3}/i.test(witness) &&
        before.text.indexOf(witness) === first &&
        before.text.indexOf(witness, first + 1) === -1
      ) {
        const next = after.text.indexOf(witness);
        if (next >= 0 && after.text.indexOf(witness, next + 1) === -1) {
          const offset = next + oldOffset - first,
            other = newOwners?.at(offset),
            parent = newOwners?.at(offset, true);
          const sameOwner = owner?.key
            ? !!counterpart && other === counterpart
            : !other?.key && other?.kind === owner?.kind;
          const sameParent = named
            ? oldOwners.keys.get(named.key) === named &&
              !!parent &&
              newOwners.keys.get(namedKey) === parent
            : !parent;
          if (sameOwner && sameParent) {
            location = position(after, offset);
            method = 'excerpt';
          }
        }
      }
    }
    if (
      !location &&
      (!named || (oldOwners.keys.get(named.key) === named && newOwners?.keys.get(namedKey))) &&
      (pair.probes ?? 0) < 16
    ) {
      pair.probes = (pair.probes ?? 0) + 1;
      const moved = neighborhood(before, after, row);
      const enclosure = moved === null ? undefined : newOwners?.at(after.starts[moved] + col - 1, true);
      if (moved !== null && (named ? enclosure === newOwners.keys.get(namedKey) : !enclosure)) {
        location = { anchor: moved + 1, column: seed.column };
        method = 'context';
      }
    }
    if (
      !location &&
      counterpart &&
      (seed.column || oldOwners.at(Math.max(oldOffset, before.end(row) - 1)) === owner)
    ) {
      location = position(after, counterpart.entry);
      method = counterpart.kind;
    }
    if (!location) return null;
    const isolatedLine =
      method === 'line' && !named && !strongNeighbor(before, after, row, location.anchor - 1);
    const lostContext =
      isolatedLine &&
      /^(?:[{}()[\];,\s]*|(?:return(?:\s+(?:-?\d+(?:\.\d+)?|true|false|null|nil|None))?|break|continue|pass)\s*;?)$/.test(
        before.line(row).trim(),
      ) &&
      [-3, -2, -1, 1, 2, 3].filter(
        (d) => row + d >= 0 && row + d < before.count && before.line(row + d).trim().length >= 12,
      ).length >= 2;
    return {
      seed: currentSeed(seed, file, location, method),
      method,
      ...(renamedKey && { renamed: true }),
      ...(isolatedLine && { isolatedLine: true, lostContext }),
    };
  }
  apply(basis, notes, selection, trails) {
    const report = { matched: 0, unresolved: 0, locations: [] };
    const next = [],
      items = [],
      reported = new Set();
    for (const seed of basis.seeds) {
      let options;
      const index = seed.member ?? 0,
        leaf = selection?.kind === 'group' ? selection.items[index]?.selection : selection;
      const primary =
        !seed.trace && leaf?.kind === 'source' && leaf.file === seed.file && leaf.line === seed.anchor;
      const optionList = (o) => {
        options = o;
      };
      const hit = primary && trails ? trails.resolve(seed, optionList) : this.map(seed, optionList);
      if (hit) next.push(hit.seed);
      if ((!hit || hit.method) && primary && !items.some((item) => item.index === index)) {
        items.push({
          index,
          file: seed.file,
          line: seed.anchor,
          ...(hit
            ? {
                current: {
                  file: hit.seed.file,
                  line: hit.seed.anchor,
                  column: hit.seed.column,
                  hash: this.current.files.get(hit.seed.file).hash,
                },
              }
            : { unresolved: true, ...(options?.length && { options }) }),
        });
      }
      if (hit && !hit.method) continue;
      const key = JSON.stringify([seed.file, seed.anchor, seed.column ?? null]);
      if (reported.has(key)) continue;
      reported.add(key);
      if (hit) report.matched++;
      else report.unresolved++;
      if (report.locations.length < 16)
        report.locations.push({
          file: seed.file,
          line: seed.anchor,
          ...(seed.column && { column: seed.column }),
          ...(hit && {
            ...(hit.renamed && { renamed: true }),
            ...(hit.via && { via: hit.via }),
            currentFile: hit.seed.file,
            currentLine: hit.seed.anchor,
            ...(hit.seed.column && { currentColumn: hit.seed.column }),
            method: hit.method,
          }),
        });
    }
    basis.capturedSeeds = basis.seeds;
    basis.seeds = next;
    if (report.matched || report.unresolved) {
      if (report.matched)
        notes.push(
          'The selection was matched to current project code. Recorded operations and their original locations describe the earlier run.',
        );
      if (report.unresolved)
        notes.push(
          'Some selected code could not be matched confidently after an edit. Choose the item again to include its current source.',
        );
      basis.facts.unshift(
        'The preview and recordings refer to the earlier capture. The source below is from the working folder.',
      );
      if (items.length) report.items = items;
      basis.continuity = report;
    }
    return basis;
  }
}
