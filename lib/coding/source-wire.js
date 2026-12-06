import { createHash, randomBytes } from 'node:crypto';
import { toolWire } from './tool-wire.js';
import { compactSearchPage } from './search-wire.js';
import { packSourceWindows } from './window-wire.js';

const fullHash = /^[a-f0-9]{64}$/;
const maxBases = 512;
const maxReceipts = 8;
const maxCallAge = 4;
const maxAgeMs = 90000;
const maxReceiptBytes = 8192;

function coordinates(source) {
  const { next, column, ...rest } = source;
  if (column !== undefined && (column !== 1 || source.totalLines === undefined)) rest.column = column;
  if (next?.column === 1 && Number.isSafeInteger(next.line) && Object.keys(next).length === 2)
    rest.nextLine = next.line;
  else if (next !== undefined) rest.next = next;
  return rest;
}

// Keep each requested window's full text and coordinates. In a batch, the
// first actual source header can name the same file revision for later windows.
function shareWindowLocations(sources) {
  const first = new Map();
  return sources.map((source, index) => {
    const { file, base, totalLines, ...window } = source;
    if (!base || !Number.isSafeInteger(totalLines) || typeof source.text !== 'string') return source;
    const key = JSON.stringify([file, base, totalLines]);
    const prior = first.get(key);
    if (prior) return { sameFileAs: prior, ...window };
    first.set(key, index + 1);
    return source;
  });
}

function smallerPage(original, packed) {
  // Leave short, mixed pages alone when the added directory metadata costs more.
  return JSON.stringify(packed).length + 64 <= JSON.stringify(original).length ? packed : original;
}

function filePage(value) {
  if (!Array.isArray(value.files) || value.files.length < 3) return value;
  const { files, ...rest } = value;
  const groups = [];
  for (let i = 0; i < files.length;) {
    const start = i++,
      directory = files[start].slice(0, files[start].lastIndexOf('/') + 1);
    while (
      directory &&
      i < files.length &&
      files[i].slice(0, files[i].lastIndexOf('/') + 1) === directory
    )
      i++;
    const names = files.slice(start, i);
    if (names.length >= 3 && directory.length * (names.length - 1) >= 52)
      groups.push({ directory, names: names.map((f) => f.slice(directory.length)) });
    else groups.push(...names);
  }
  return smallerPage(value, { paths: groups, ...rest });
}

function modulePage(value, module) {
  if (!Array.isArray(value.entries) || value.entries.length < 3) return value;
  const directory = module ? module + '/' : '',
    modules = [],
    files = [];
  for (const entry of value.entries) {
    if (
      typeof entry.module === 'string' &&
      Object.keys(entry).length === 2 &&
      Number.isSafeInteger(entry.files) &&
      !files.length &&
      entry.module.startsWith(directory)
    )
      modules.push([entry.module.slice(directory.length), entry.files]);
    else if (
      typeof entry.file === 'string' &&
      Object.keys(entry).length === 1 &&
      entry.file.startsWith(directory)
    )
      files.push(entry.file.slice(directory.length));
    else return value;
  }
  const { entries, ...rest } = value;
  return smallerPage(value, {
    ...(directory && { directory }),
    ...(modules.length && { modulesWithFileCounts: modules }),
    ...(files.length && { files }),
    ...rest,
  });
}

// A receipt contains fingerprints of complete displayed lines. The MCP process
// echoes the receipts it actually received. Parallel calls cannot cite a sibling
// response that had not arrived when their arguments left the client.
function sourcePassage(source, base, previous, sent, replay) {
  const { hash, ...rest } = source;
  const location = { ...rest, base };
  if (typeof source.text !== 'string' || !Number.isSafeInteger(source.first)) return location;
  if (replay && Buffer.byteLength(source.text) > maxReceiptBytes) return location;
  const first = source.first;
  if (source.last < first) return location;
  const lines = source.text.split('\n'),
    last = first + lines.length - 1;
  if (lines.length > 250 || (source.last !== undefined && source.last !== last)) return location;
  const fingerprints = lines.map((line, i) => {
    if ((!i && source.column > 1) || (first + i === source.next?.line && source.next.column > 1))
      return null;
    return createHash('sha256').update(line, 'utf16le').digest('base64');
  });
  const key = JSON.stringify([source.file, base]);
  const known = (i) =>
    fingerprints[i] !== null &&
    previous.some((book) => book.get(key)?.get(first + i) === fingerprints[i]);
  let lo = 0,
    hi = lines.length;
  if (!replay) {
    while (lo < hi && known(lo)) lo++;
    while (hi > lo && known(hi - 1)) hi--;
  }
  let result = location;
  if (lo || hi < lines.length) {
    const { text, ...header } = location;
    const priorLines = [];
    if (lo) priorLines.push([first, first + lo - 1]);
    if (hi < lines.length) priorLines.push([first + hi, last]);
    const candidate =
      lo === hi
        ? { ...header, last, alreadyShown: true }
        : {
            ...header,
            priorLines,
            textFrom: first + lo,
            text: lines.slice(lo, hi).join('\n'),
          };
    // Long indentation and repeated separators compress well in real tokenizers.
    // Require substantive omitted content as well as savings after marker overhead.
    const omitted = lines.slice(0, lo).concat(lines.slice(hi)).join(' ');
    if (
      omitted.replace(/\s+|(.)\1{3,}/gu, '').length >= 96 &&
      JSON.stringify(location).length - JSON.stringify(candidate).length >= 80
    )
      result = candidate;
    else {
      lo = 0;
      hi = lines.length;
    }
  }
  if (hi > lo) {
    let rows = sent.get(key);
    if (!rows) sent.set(key, (rows = new Map()));
    for (let i = lo; i < hi; i++) if (fingerprints[i] !== null) rows.set(first + i, fingerprints[i]);
  }
  return result;
}

export class ManagedSourceWire {
  constructor() {
    this.namespace = randomBytes(8).readBigUInt64BE().toString();
    this.number = 0;
    this.calls = 0;
    this.bases = new Map();
    this.revisions = new Map();
    this.deliveries = new Map();
  }
  begin() {
    return ++this.calls;
  }
  clear() {
    this.bases.clear();
    this.revisions.clear();
    this.deliveries.clear();
  }
  base(file, hash) {
    const key = file + '\0' + hash;
    if (this.bases.has(key)) return this.bases.get(key);
    // Keep every issued base usable for the whole request. An unusually wide
    // investigation can keep using exact SHA-256 once the table is full.
    if (this.bases.size >= maxBases) return hash;
    const handle = 'v' + this.namespace + '-' + ++this.number;
    this.revisions.set(handle, { file, hash });
    this.bases.set(key, handle);
    return handle;
  }
  // Expand only a revision argument of the correct tool and file. The ordinary
  // strict schema, freshness, line coverage, privacy and review still run.
  arguments(tool, args, wire = 3) {
    if (
      wire === 4 &&
      tool === 'replace_match' &&
      typeof args?.match === 'string' &&
      /^m[A-Za-z0-9_-]{16}$/.test(args.match)
    ) {
      return {
        ...args,
        match: 'tc_match_' + Buffer.from(args.match.slice(1), 'base64url').toString('hex'),
      };
    }
    const field = tool === 'edit_lines' ? 'base' : tool === 'write_file' ? 'expectedHash' : null;
    if (!field || typeof args?.[field] !== 'string' || !args[field].startsWith('v')) return args;
    const revision = this.revisions.get(args[field]);
    if (!revision || revision.file !== args.file)
      throw Error('This source revision is unavailable for this file. Read its current lines again.');
    return { ...args, [field]: revision.hash };
  }
  present(tool, value, args, call, seen, privacyRevision, wireVersion = 3, compactEvidence = false) {
    const now = performance.now();
    for (const [receipt, entry] of this.deliveries) {
      if (
        this.calls - entry.call > maxCallAge ||
        now - entry.at >= maxAgeMs ||
        entry.privacy !== privacyRevision
      )
        this.deliveries.delete(receipt);
    }
    const previous = [],
      priorOutlines = new Set();
    if (Array.isArray(seen))
      for (const receipt of seen.slice(-maxCallAge)) {
        const delivery = this.deliveries.get(receipt);
        if (delivery && delivery.call < call) {
          previous.push(delivery.rows);
          if (delivery.outline) priorOutlines.add(delivery.outline);
        }
      }
    const sent = new Map();
    const passage = (s, replay) => {
      if (typeof s.file !== 'string' || !fullHash.test(s.hash)) return s;
      const visible = sourcePassage(s, this.base(s.file, s.hash), [...previous, sent], sent, replay);
      return wireVersion === 4 ? coordinates(visible) : visible;
    };
    let outlineReceipt, fullWindows;
    let display = value;
    if (tool === 'read_file') {
      display = passage(value, true);
      if (args.fullHash === true && fullHash.test(value.hash))
        display = { ...display, hash: value.hash };
    } else if (tool === 'project_context' && Array.isArray(value.sources)) {
      display = { ...value, sources: value.sources.map((s) => passage(s, !!args.windows)) };
      if (wireVersion === 4 && args.windows && display.sources.length > 1) {
        if (compactEvidence && Object.keys(value).length === 1) fullWindows = display.sources;
        display.sources = shareWindowLocations(display.sources);
      }
      if (value.outline) {
        const outline = passage(value.outline, true);
        const { symbols, ...rest } = outline;
        display.outline =
          Array.isArray(symbols) &&
          symbols.every(
            (s) =>
              Object.keys(s).length === 2 && typeof s.name === 'string' && Number.isSafeInteger(s.line),
          )
            ? smallerPage(outline, { ...rest, symbolsByLine: symbols.map((s) => [s.line, s.name]) })
            : outline;
        if (wireVersion === 4 && Array.isArray(symbols) && symbols.length) {
          const offset = args.offset ?? 0;
          const fingerprint = createHash('sha256')
            .update(JSON.stringify([offset, value.outline]))
            .digest('base64');
          const reference = { ...rest, symbolsAlreadyShownAt: offset };
          if (
            args.query &&
            priorOutlines.has(fingerprint) &&
            smallerPage(display.outline, reference) === reference
          )
            display.outline = reference;
          else outlineReceipt = fingerprint;
        }
      }
    } else if (tool === 'project_context' && value.entries) {
      display = modulePage(value, args.module);
    } else if (tool === 'list_files') {
      display = filePage(value);
    } else if (tool === 'search_project' && value.revisions) {
      display = {
        ...value,
        ...(wireVersion === 4 &&
          Array.isArray(value.matches) && {
            matches: value.matches.map((hit) =>
              /^tc_match_[a-f0-9]{24}$/.test(hit.match)
                ? { ...hit, match: 'm' + Buffer.from(hit.match.slice(9), 'hex').toString('base64url') }
                : hit,
            ),
          }),
        revisions: Object.fromEntries(
          Object.entries(value.revisions).map(([file, hash]) => [
            file,
            fullHash.test(hash) ? this.base(file, hash) : hash,
          ]),
        ),
      };
    }
    const original = toolWire(tool, display);
    const wire = fullWindows
      ? packSourceWindows(fullWindows, original)
      : compactEvidence && wireVersion === 4 && tool === 'search_project'
        ? compactSearchPage(display, original)
        : original;
    if (
      (!sent.size && !outlineReceipt) ||
      this.calls - call > maxCallAge ||
      Buffer.byteLength(wire) > maxReceiptBytes
    )
      return { wire };
    const receipt = randomBytes(12).toString('base64url');
    this.deliveries.set(receipt, {
      call,
      at: now,
      privacy: privacyRevision,
      rows: sent,
      outline: outlineReceipt,
    });
    if (this.deliveries.size > maxReceipts) this.deliveries.delete(this.deliveries.keys().next().value);
    return { wire, receipt };
  }
}
