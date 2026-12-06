import assert from 'node:assert/strict';

// Decode exact windows using only the delivered header and the declared block
// lengths. Source may itself contain blank lines, JSON headers, or a final newline.
export function readWindowBlocks(wire) {
  const rows = wire.split('\n'),
    first = JSON.parse(rows[0]);
  if (!Array.isArray(first.windows)) return null;
  const blocks = [];
  let cursor = 1;
  while (cursor < rows.length) {
    assert.equal(rows[cursor++], '');
    const { block, file, base, totalLines, first: start, last } = JSON.parse(rows[cursor++]);
    assert.equal(block, blocks.length + 1);
    assert(
      Number.isSafeInteger(start) &&
        Number.isSafeInteger(last) &&
        start >= 1 &&
        last >= start &&
        last <= totalLines,
    );
    const body = rows.slice(cursor, cursor + last - start + 1);
    assert.equal(body.length, last - start + 1);
    blocks.push({ file, base, totalLines, start, body, used: new Set() });
    cursor += body.length;
  }
  const sources = first.windows.map(({ block, first, last, ...meta }) => {
    const b = blocks[block - 1];
    assert(b && first >= b.start && last < b.start + b.body.length && first <= last);
    for (let n = first; n <= last; n++) b.used.add(n);
    return {
      file: b.file,
      base: b.base,
      totalLines: b.totalLines,
      first,
      last,
      ...meta,
      text: b.body.slice(first - b.start, last - b.start + 1).join('\n'),
    };
  });
  for (const b of blocks)
    assert.equal(b.used.size, b.body.length, 'No unrequested gap may enter the reply');
  return sources;
}

// Decode the model-visible response independently of the encoder. Original
// structured data supplies expected lengths so blank lines and JSON-like code
// cannot be mistaken for boundaries between source blocks.
export class EvidenceReader {
  constructor(wire = 2) {
    this.wire = wire;
    this.outlines = new Map();
    this.revisions = new Map();
    this.seen = new Map();
    this.passages = 0;
    this.referenced = 0;
  }
  bind(base, file, hash) {
    if (base === hash) return;
    assert.match(base, /^v\d{1,20}-\d+$/);
    const binding = [file, hash];
    if (this.revisions.has(base)) assert.deepEqual(this.revisions.get(base), binding);
    this.revisions.set(base, binding);
  }
  check(tool, value, wire, args) {
    if (tool === 'project_context' && args.windows && wire.startsWith('{"windows":')) {
      const sources = readWindowBlocks(wire);
      assert.equal(sources.length, value.sources.length);
      const plain = sources
        .map(({ text, ...header }) => JSON.stringify(header) + '\n' + text)
        .join('\n\n');
      return this.check(tool, value, plain, args);
    }
    let pos = 0;
    const consume = (wanted) => {
      assert(wire.startsWith(wanted, pos), 'Wire differs from the expected source or separator');
      pos += wanted.length;
    };
    const header = () => {
      const end = wire.indexOf('\n', pos);
      const raw = wire.slice(pos, end < 0 ? undefined : end);
      pos += raw.length;
      return JSON.parse(raw);
    };
    const normalize = (item, expected) => {
      if (Object.hasOwn(item, 'base')) {
        this.bind(item.base, expected.file, expected.hash);
        const { base, ...rest } = item;
        return { ...rest, hash: expected.hash };
      }
      return item;
    };
    const outline = (received, expected) => {
      const { symbolsByLine, symbolsAlreadyShownAt, ...rest } = normalize(received, expected);
      const key = JSON.stringify([rest.file, rest.hash, args.offset ?? 0]);
      if (symbolsAlreadyShownAt !== undefined) {
        assert.equal(this.wire, 4);
        assert(args.query);
        assert.equal(symbolsAlreadyShownAt, args.offset ?? 0);
        assert(this.outlines.has(key), 'An outline reference needs a delivered outline page');
        return { ...rest, symbols: this.outlines.get(key) };
      }
      const result = symbolsByLine
        ? { ...rest, symbols: symbolsByLine.map(([line, name]) => ({ name, line })) }
        : rest;
      this.outlines.set(key, result.symbols);
      return result;
    };
    const locations = [];
    const source = (expected) => {
      let location = header();
      if (Object.hasOwn(location, 'sameFileAs')) {
        assert.equal(this.wire, 4);
        assert(args.windows);
        const { sameFileAs, ...rest } = location,
          prior = locations[sameFileAs - 1];
        assert(
          Number.isSafeInteger(sameFileAs) &&
            prior &&
            !Object.hasOwn(rest, 'base') &&
            !Object.hasOwn(rest, 'file') &&
            !Object.hasOwn(rest, 'totalLines'),
        );
        location = { ...prior, ...rest };
      }
      locations.push(
        location.base && { file: location.file, base: location.base, totalLines: location.totalLines },
      );
      const raw = normalize(location, expected),
        { priorLines, textFrom, alreadyShown, ...meta } = raw;
      if (this.wire === 4) {
        if (meta.totalLines !== undefined && meta.column === undefined) meta.column = 1;
        if (meta.nextLine !== undefined) {
          assert(!Object.hasOwn(meta, 'next'));
          meta.next = { line: meta.nextLine, column: 1 };
          delete meta.nextLine;
        }
      }
      const { text: expectedText, alreadyShown: previouslySuppressed, ...base } = expected;
      const key = JSON.stringify([expected.file, expected.hash]);
      if (!this.seen.has(key)) this.seen.set(key, new Map());
      const seen = this.seen.get(key);
      if (expectedText === undefined && !previouslySuppressed) {
        assert.deepEqual(raw, base);
        return expected;
      }
      this.passages++;
      let body = expectedText;
      if (previouslySuppressed) {
        const rows = [];
        for (let line = expected.first; line <= expected.last; line++) {
          assert(seen.has(line), 'Legacy marker must refer to a delivered passage');
          rows.push(seen.get(line));
        }
        body = rows.join('\n');
      }
      const lines = body.split('\n'),
        wanted = [],
        covered = new Set();
      if (alreadyShown && !Object.hasOwn(base, 'last')) {
        assert.equal(meta.last, expected.first + lines.length - 1);
        delete meta.last;
      }
      assert.deepEqual(meta, base);
      const ranges = alreadyShown
        ? [[expected.first, expected.first + lines.length - 1]]
        : priorLines || [];
      if (tool === 'read_file' || args.windows)
        assert.equal(ranges.length, 0, 'An explicit read must replay text');
      for (const [start, stop] of ranges) {
        assert(start >= expected.first && stop < expected.first + lines.length && stop >= start);
        for (let line = start; line <= stop; line++) {
          assert(seen.has(line), 'A reference has no physically delivered source line');
          assert.equal(seen.get(line), lines[line - expected.first]);
          covered.add(line);
        }
      }
      this.referenced += covered.size;
      for (const [i, text] of lines.entries()) {
        const line = i + expected.first;
        if (!covered.has(line)) {
          if (!wanted.length && priorLines) assert.equal(textFrom, line);
          wanted.push(text);
          seen.set(line, text);
        }
      }
      if (!alreadyShown) consume('\n' + wanted.join('\n'));
      const canonical = { ...base, text: body };
      // Semantic results without elision derive the end from their text.
      if (previouslySuppressed) delete canonical.last;
      return canonical;
    };
    if (tool === 'read_file') {
      const canonical = source(value);
      assert.equal(pos, wire.length);
      return canonical;
    }
    if (tool === 'project_context' && value.sources?.length) {
      const { sources, outline: expectedOutline, ...rest } = value;
      if (expectedOutline || Object.keys(rest).length) {
        const meta = header();
        if (expectedOutline) meta.outline = outline(meta.outline, expectedOutline);
        assert.deepEqual(meta, { ...rest, ...(expectedOutline && { outline: expectedOutline }) });
        consume('\n');
      }
      const delivered = sources.map((s, i) => {
        if (i) consume('\n\n');
        return source(s);
      });
      assert.equal(pos, wire.length);
      return { ...value, sources: delivered };
    }
    let decoded = JSON.parse(wire);
    if (tool === 'list_files' && decoded.paths) {
      const { paths, ...rest } = decoded;
      decoded = {
        ...rest,
        files: paths.flatMap((p) =>
          typeof p === 'string' ? [p] : p.names.map((n) => p.directory + n),
        ),
      };
    }
    if (tool === 'project_context' && value.entries && !decoded.entries) {
      const { directory = '', modulesWithFileCounts = [], files = [], ...rest } = decoded;
      decoded = {
        ...rest,
        entries: [
          ...modulesWithFileCounts.map(([n, files]) => ({ module: directory + n, files })),
          ...files.map((n) => ({ file: directory + n })),
        ],
      };
    }
    if (tool === 'project_context' && value.outline && !value.sources?.length)
      decoded.outline = outline(decoded.outline, value.outline);
    if (tool === 'search_project') {
      if (decoded.columns) {
        const { files, columns, matches, nextOffset } = decoded;
        decoded = {
          revisions: Object.fromEntries(files),
          nextOffset,
          matches: matches.map((row) => {
            const hit = { ...decoded.defaults };
            for (const [i, x] of row.entries()) if (x !== null) hit[columns[i]] = x;
            hit.file = files[hit.fileIndex][0];
            delete hit.fileIndex;
            if (decoded.endLineEquals) {
              assert.equal(decoded.endLineEquals, 'line');
              hit.endLine = hit.line;
            }
            if (typeof hit.text === 'number') hit.text = decoded.textByIndex[hit.text];
            return hit;
          }),
        };
      }
      for (const [file, base] of Object.entries(decoded.revisions)) {
        this.bind(base, file, value.revisions[file]);
        decoded.revisions[file] = value.revisions[file];
      }
      const { coverage, ...safe } = value;
      if (this.wire === 4)
        for (const hit of decoded.matches) {
          if (/^m[A-Za-z0-9_-]{16}$/.test(hit.match))
            hit.match = 'tc_match_' + Buffer.from(hit.match.slice(1), 'base64url').toString('hex');
        }
      assert.deepEqual(decoded, safe);
      decoded.matches = decoded.matches.map(({ match, contextFrom, ...m }) => ({
        ...m,
        ...(match && { match: true }),
        ...(contextFrom !== undefined && {
          contextFrom: typeof contextFrom === 'string' ? true : contextFrom,
        }),
      }));
    } else assert.deepEqual(decoded, value);
    // Continuations are generated separately in each immutable search view.
    if ((tool === 'search_project' || tool === 'list_files') && decoded.nextOffset !== null)
      decoded.nextOffset = '<next>';
    return decoded;
  }
}
