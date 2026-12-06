import { sourceLineBreaks } from '../sources.js';
import { projectPath } from '../coding/project-path.js';
import { diffChars, structuredPatch } from 'diff';
import { TextLines } from '../coding/line-edits.js';
import { sourceOwners } from '../coding/source-identity.js';
import { sourceName } from '../coding/files.js';
import { maxSites } from './source-evidence.js';

const fileBytes = 512 * 1024,
  maxBytes = 4 * 1024 * 1024,
  maxFiles = 24;
const commonLine = (line) =>
  line.length > 140 ||
  /<[^>]+>.*<[a-z][^>]*>/i.test(line) ||
  /;\s*[^}\s;]|}\s*(?:[a-zA-Z_$#.(]|[>+~]\s*\S)/.test(line);
function witnesses(view, line, intervals) {
  const windows = [];
  const base = view.doc.starts[line - 1],
    length = view.doc.line(line - 1).length;
  view.owners ??= sourceOwners(view.file, view.doc.text) ?? false;
  if (view.owners && !view.containers)
    view.containers = new Set(view.owners.all.map((o) => o.parent).filter(Boolean));
  for (const [from, to] of intervals) {
    if (to > from) windows.push([from + 1, to + 1]);
    const a = view.owners && view.owners.at(base + from);
    const b = view.owners && view.owners.at(base + Math.max(from, to - 1));
    // The opening position can identify its own control/declaration. Do not
    // extend a match over an entire containing layout or into sibling controls.
    if (
      a &&
      a === b &&
      (!view.containers.has(a) || base + to <= a.openEnd) &&
      a.entry >= base &&
      a.entry < base + length &&
      (to > from || (from > 0 && view.owners.at(base + from - 1) === a))
    )
      windows.push([a.entry - base + 1, a.entry - base + 2]);
  }
  windows.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const merged = [];
  for (const [a, b] of windows) {
    const prior = merged.at(-1);
    if (prior && prior[1] >= a) prior[1] = Math.max(prior[1], b);
    else merged.push([a, b]);
  }
  const offset = line === 1 ? view.doc.bom.length : 0;
  return offset ? merged.map(([a, b]) => [a + offset, b + offset]) : merged;
}
function narrow(site, left, right) {
  const a = left.doc.line(site.before.first - 1),
    b = right.doc.line(site.after.first - 1);
  if (!commonLine(a) && !commonLine(b)) return true;
  if (a.length + b.length > 131072) return false;
  const changes = diffChars(a, b, { timeout: 50, maxEditLength: 1536 });
  if (!changes || changes.length > 97) return false;
  let l = 0,
    r = 0,
    i = 0;
  const old = [],
    current = [];
  while (i < changes.length) {
    const part = changes[i];
    if (!part.added && !part.removed) {
      l += part.value.length;
      r += part.value.length;
      i++;
      continue;
    }
    const first = l,
      next = r;
    while (i < changes.length && (changes[i].added || changes[i].removed)) {
      const edit = changes[i++];
      if (edit.added) r += edit.value.length;
      else l += edit.value.length;
    }
    old.push([first, l]);
    current.push([next, r]);
  }
  site.before.columns = witnesses(left, site.before.first, old);
  site.after.columns = witnesses(right, site.after.first, current);
  return true;
}
function decode(bytes) {
  if (bytes.includes(0)) return null;
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return null;
  }
}
// Coordinates here come from full, digest-checked version blobs. The visual
// diff is paginated and clips long lines, so it cannot supply these witnesses.
export function changeSites(rows, from, to, read) {
  const groups = [],
    sites = [],
    coveredFiles = new Set(),
    omitted = new Set();
  let bytes = 0,
    files = 0,
    supporting = 0;
  const deadline = performance.now() + 650;
  for (const row of rows) {
    if (row.support) {
      supporting++;
      continue;
    }
    try {
      projectPath(row.file);
    } catch {
      omitted.add(row.file);
      continue;
    }
    const l = from.get(row.file),
      r = to.get(row.file);
    if (
      l?.[0] === r?.[0] ||
      !sourceName.test(row.file) ||
      l?.[3] ||
      r?.[3] ||
      performance.now() > deadline ||
      files >= maxFiles ||
      Math.max(l?.[1] ?? 0, r?.[1] ?? 0) > fileBytes ||
      bytes + (l?.[1] ?? 0) + (r?.[1] ?? 0) > maxBytes
    ) {
      omitted.add(row.file);
      continue;
    }
    files++;
    bytes += (l?.[1] ?? 0) + (r?.[1] ?? 0);
    const before = l ? decode(read(l[0], l[1])) : '',
      after = r ? decode(read(r[0], r[1])) : '';
    if (before === null || after === null) {
      omitted.add(row.file);
      continue;
    }
    const breaks = sourceLineBreaks(row.file);
    const left = { file: row.file, doc: new TextLines(before, breaks) },
      right = { file: row.file, doc: new TextLines(after, breaks) };
    // The line numbering has to agree with source attribution, including CR-only and Unicode files.
    const normalize = (text) => text.replace(/^\uFEFF/, '').replace(breaks, '\n');
    const diff = structuredPatch(row.file, row.file, normalize(before), normalize(after), '', '', {
      context: 0,
      timeout: 150,
    });
    if (!diff || !diff.hunks.length) {
      omitted.add(row.file);
      continue;
    }
    const candidates = [];
    let incomplete = false;
    for (const h of diff.hunks) {
      if (candidates.length >= maxSites || performance.now() > deadline) {
        incomplete = true;
        break;
      }
      const site = { file: row.file, ...(row.attribution && { attribution: row.attribution }) };
      if (h.oldLines && l)
        site.before = { hash: l[0], first: h.oldStart, last: h.oldStart + h.oldLines - 1 };
      if (h.newLines && r)
        site.after = { hash: r[0], first: h.newStart, last: h.newStart + h.newLines - 1 };
      if (!site.before && !site.after) continue;
      if (h.oldLines === 1 && h.newLines === 1 && !narrow(site, left, right)) {
        incomplete = true;
        continue;
      }
      if (
        h.oldLines &&
        h.newLines &&
        (h.oldLines !== 1 || h.newLines !== 1) &&
        h.lines.some((line) => commonLine(line.slice(1)))
      ) {
        // A multi-line rewrite containing shared source lines has no reliable character alignment.
        incomplete = true;
        continue;
      }
      candidates.push(site);
    }
    if (candidates.length) groups.push(candidates);
    if (incomplete || !candidates.length) omitted.add(row.file);
  }
  // Cover distinct files before adding a second hunk from the same file.
  for (let rank = 0; rank < maxSites; rank++)
    for (const group of groups) {
      const site = group[rank];
      if (!site) continue;
      if (sites.length === maxSites) omitted.add(site.file);
      else {
        sites.push(site);
        coveredFiles.add(site.file);
      }
    }
  return {
    sites,
    changedFiles: rows.length,
    analyzedFiles: coveredFiles.size,
    omittedFiles: omitted.size,
    supportingFiles: supporting,
  };
}
