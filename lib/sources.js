import { projectPrivacy } from './security/private-paths.js';
import { maskedText } from './security/credentials.js';
import { createHash } from 'node:crypto';
import { readFileSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { AnyMap, originalPositionFor, sourceContentFor } from '@jridgewell/trace-mapping';
import { buildSourceIndex, symbolAt } from './source-index.js';

const script = /\.(?:[cm]?[jt]sx?)$/i;
export const sourceLineBreaks = (file) =>
  script.test(file) ? /\r\n|[\r\n\u2028\u2029]/g : /\r\n|[\r\n]/g;
const code =
  /\.(?:[cm]?[jt]sx?|py|go|rs|rb|java|kt|kts|cs|php|swift|c|h|cc|cpp|hpp|scala|sql|vue|svelte|html|css)$/i;
const blocked = new Set(['node_modules', 'vendor', '__pycache__']);
const maxBytes = 2 * 1024 * 1024;
// On Windows the native resolver avoids walking each path component in JavaScript.
// Keep the archive root spelling stable for workspaces created by earlier releases.
function canonicalFile(file) {
  if (process.platform !== 'win32') return realpathSync(file);
  try {
    return realpathSync.native(file);
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') throw error;
    return realpathSync(file);
  }
}
const sha = (value) => createHash('sha256').update(value).digest('hex');

export class Sources {
  constructor(root) {
    this.root = realpathSync(root);
    if (!statSync(this.root).isDirectory()) throw new Error('Source root must be a directory.');
    this.cache = new Map();
  }
  relative(input) {
    if (typeof input !== 'string' || input.length > 2048 || /[\x00-\x1f]/.test(input)) return null;
    try {
      const local = input.startsWith('file:') ? fileURLToPath(input) : input.replaceAll('\\', '/');
      const rel = path.relative(this.root, path.resolve(this.root, local)).split(path.sep).join('/');
      if (
        !rel ||
        path.isAbsolute(rel) ||
        rel.includes(':') ||
        projectPrivacy(this.root).hides(rel) ||
        rel.split('/').some((part) => part.startsWith('.') || blocked.has(part.toLowerCase()))
      )
        return null;
      return rel;
    } catch {
      return null;
    }
  }
  load(rel, isMap = false) {
    if (!rel || !(isMap ? /\.map$/i : code).test(rel)) return null;
    try {
      const full = canonicalFile(path.resolve(this.root, rel));
      const resolved = this.relative(full);
      if (!resolved || !(isMap ? /\.map$/i : code).test(resolved)) return null;
      const st = statSync(full, { bigint: true });
      if (!st.isFile() || st.size > maxBytes) return null;
      const fingerprint = [st.ino, st.mtimeNs, st.ctimeNs, st.size].join('/');
      const cached = this.cache.get(full);
      if (cached?.fingerprint === fingerprint) return cached;
      const bytes = readFileSync(full);
      if (bytes.length > maxBytes) return null;
      const content = bytes.toString('utf8');
      const item = {
        fingerprint,
        full,
        content,
        hash: sha(bytes),
        lines: content.split(sourceLineBreaks(rel)),
      };
      if (this.cache.size >= 24) this.cache.delete(this.cache.keys().next().value);
      this.cache.set(full, item);
      return item;
    } catch {
      return null;
    }
  }
  locate(claim) {
    let file = this.relative(claim.file);
    if (!file || !code.test(file)) return null;
    let { line, column, symbol, expectedHash } = claim;
    let evidence = 'instrumented';
    let verification = expectedHash ? 'runtime-hash' : 'workspace-at-ingest';
    let conflictingMap = false;
    if (claim.generated) {
      const unresolved = { file, line, column, evidence: 'generated', verification: 'unmapped' };
      if (!line || !column) return unresolved;
      try {
        const sidecar = this.load(file + '.map', true);
        if (!sidecar) return unresolved;
        sidecar.map ??= AnyMap(JSON.parse(sidecar.content), pathToFileURL(sidecar.full).href);
        const hit = originalPositionFor(sidecar.map, { line, column: column - 1 });
        const mapped = this.relative(hit.source);
        if (!mapped || !code.test(mapped) || !hit.line) return unresolved;
        const embedded = sourceContentFor(sidecar.map, hit.source);
        if (embedded != null) {
          const mapHash = sha(embedded);
          if (!expectedHash) {
            expectedHash = mapHash;
            verification = 'map-content';
          } else conflictingMap = mapHash !== expectedHash;
        }
        file = mapped;
        line = hit.line;
        column = hit.column + 1;
        symbol = hit.name ?? symbol;
        evidence = 'source-map';
      } catch {
        return unresolved;
      }
    }
    const ref = { file, line, column, symbol, evidence };
    const item = this.load(file);
    if (!item) return { ...ref, verification: 'unavailable' };
    if (conflictingMap || (expectedHash && expectedHash !== item.hash))
      return { ...ref, verification: 'hash-mismatch' };
    if (!line || line > item.lines.length || (column && column > item.lines[line - 1].length + 1)) {
      return { ...ref, verification: line ? 'invalid-position' : 'file-only', captureHash: item.hash };
    }
    if (!symbol && script.test(file)) {
      if (item.symbolIndex === undefined) {
        try {
          item.symbolIndex = buildSourceIndex(file, item.content);
        } catch {
          item.symbolIndex = null;
        }
      }
      if (item.symbolIndex) {
        const offset = column ? column - 1 : Math.max(0, item.lines[line - 1].search(/\S/));
        ref.symbol = symbolAt(item.symbolIndex, line, offset);
      } else ref.symbolStatus = 'syntax-unavailable';
    }
    return { ...ref, captureHash: item.hash, verification };
  }
  excerpt(ref, radius = 2) {
    if (
      !ref?.line ||
      !['runtime-hash', 'map-content', 'workspace-at-ingest'].includes(ref.verification)
    )
      return { state: ref?.verification ?? 'unattributed' };
    const item = this.load(this.relative(ref.file));
    if (!item) return { state: 'unavailable' };
    if (item.hash !== ref.captureHash) return { state: 'changed-since-capture' };
    if (!item.displayLines) {
      const display = maskedText(item.content);
      item.displayLines =
        display === item.content ? item.lines : display.split(sourceLineBreaks(ref.file));
    }
    const first = Math.max(1, ref.line - radius);
    const last = Math.min(item.lines.length, ref.line + radius);
    return {
      state: ref.verification,
      first,
      lines: item.displayLines.slice(first - 1, last).map((value) => value.slice(0, 320)),
    };
  }
}
