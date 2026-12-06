import { columnWindows, fitUtf8, lineHeader } from './source-windows.js';
const bytes = (s) => Buffer.byteLength(s, 'utf8');
const position = (file, line) => file + '\0' + line;
function priority(seed) {
  return seed.tier ?? ((seed.depth ?? 0) > 0 ? 7 + seed.depth : 0);
}

// Bound expensive source resolution only after retaining the strongest observations.
// Within each priority, interleave independent steps so a busy trace cannot consume every slot.
export function distinctAnchors(seeds, limit, note) {
  const byPosition = new Map();
  for (const seed of seeds) {
    const key = position(seed.file, seed.anchor) + '\0' + (seed.column ?? 0);
    let item = byPosition.get(key);
    if (!item) {
      item = {
        seed,
        tier: priority(seed),
        owners: new Set(),
        roles: new Set(),
        traces: new Set(),
        terminal: false,
      };
      byPosition.set(key, item);
    } else if (priority(seed) < item.tier) {
      item.seed = seed;
      item.tier = priority(seed);
    }
    if (seed.member !== undefined) item.owners.add('member/' + seed.member);
    if (seed.trace) {
      item.traces.add(seed.trace);
      item.owners.add(seed.trace);
      item.roles.add(seed.trace + '/' + seed.layer);
    }
    item.terminal ||= !!seed.terminal;
  }
  if (byPosition.size > limit)
    note('The selection exceeded the ' + limit + ' distinct location limit.');
  const levels = new Map();
  for (const item of byPosition.values()) {
    const seed = item.seed,
      bucket = seed.trace ?? seed.member ?? '';
    if (!levels.has(item.tier)) levels.set(item.tier, new Map());
    const buckets = levels.get(item.tier);
    if (!buckets.has(bucket)) buckets.set(bucket, []);
    buckets.get(bucket).push(item);
  }
  const chosen = [];
  for (const tier of [...levels.keys()].sort((a, b) => a - b)) {
    let active = [...levels.get(tier).values()];
    for (let i = 0; active.length; i++) {
      const remaining = [];
      for (const bucket of active) {
        const item = bucket[i];
        chosen.push({
          ...item.seed,
          tier,
          owners: [...item.owners],
          roles: [...item.roles],
          traces: [...item.traces],
          terminal: item.terminal,
        });
        if (chosen.length === limit) return chosen;
        if (i + 1 < bucket.length) remaining.push(bucket);
      }
      active = remaining;
    }
  }
  return chosen;
}

// A full line discloses every reported position on it. A fragment discloses
// only the positions it actually encloses, even when several traces share a line.
const site = (s) => position(s.file, s.anchor) + '\0' + (s.column ?? 0);
export function packSource(
  ledger,
  docs,
  anchors,
  intro,
  budget,
  diagnostic = false,
  captured = anchors,
) {
  if (bytes(intro) > budget) intro = intro.slice(0, fitUtf8(intro, 0, intro.length, budget));
  let used = bytes(intro);
  const allowance = Math.max(
    64,
    Math.min(256, Math.floor((budget - used) / Math.max(1, anchors.length)) - 48),
  );
  const hints = new Map();
  for (const a of anchors) {
    const key = position(a.file, a.anchor);
    if (!hints.has(key)) hints.set(key, []);
    hints.get(key).push(a);
  }
  const blocks = ledger.map((r) => {
    const head = '\n\n' + r.file + ' [' + r.reasons[0] + ']\n';
    return {
      r,
      head,
      headerBytes: bytes(head),
      lines: docs.get(r.file).lines,
      available: docs.get(r.file).available,
      rows: new Map(),
      written: false,
      tier: 9 + r.depth,
    };
  });
  function rowFor(b, n) {
    let row = b.rows.get(n);
    if (!row) {
      const text = b.lines[n - 1];
      row = {
        n,
        text,
        points: hints.get(position(b.r.file, n)) ?? [],
        fullCost: bytes(text) + String(n).length + 4,
        full: false,
        pieces: new Map(),
        pieceBytes: 0,
      };
      b.rows.set(n, row);
    }
    return row;
  }
  const owners = new Set(),
    roles = new Set(),
    traces = new Set(),
    terminal = new Set();
  function credit(points) {
    for (const p of points) {
      for (const v of p.owners) owners.add(v);
      for (const v of p.roles) roles.add(v);
      for (const v of p.traces) traces.add(v);
      if (p.terminal) terminal.add(site(p));
    }
  }
  function includeFull(b, n) {
    if (n < b.r.first || n > b.r.last || typeof b.lines[n - 1] !== 'string') return false;
    const row = rowFor(b, n);
    if (row.full) return false;
    const delta = row.fullCost - row.pieceBytes + (b.written ? 0 : b.headerBytes);
    if (used + delta > budget) return false;
    used += delta;
    row.full = b.written = true;
    row.pieces.clear();
    row.pieceBytes = 0;
    credit(row.points);
    return true;
  }
  function excerpt(row, window, focusColumn) {
    const { start, end } = window;
    return {
      start,
      end,
      focusColumn,
      cost:
        lineHeader(row.n, start, end, row.text.length).length + bytes(row.text.slice(start, end)) + 1,
    };
  }
  function includePiece(c, piece) {
    const { b, row } = c;
    if (row.full) return false;
    const prior = row.pieces.get(c)?.cost ?? 0;
    const delta = piece.cost - prior + (b.written ? 0 : b.headerBytes);
    if (used + delta > budget) return false;
    used += delta;
    b.written = true;
    row.pieces.set(c, piece);
    row.pieceBytes += piece.cost - prior;
    credit(c.points);
    return true;
  }
  const candidates = [];
  function candidate(b, row, points, window) {
    const tier = Math.min(...points.map((p) => p.tier));
    const c = {
      b,
      row,
      points,
      tier,
      owners: new Set(points.flatMap((p) => p.owners)),
      roles: new Set(points.flatMap((p) => p.roles)),
      cost: row.fullCost,
    };
    b.tier = Math.min(b.tier, tier);
    if (window) {
      const focus = points.find((p) => p.tier === tier).column;
      c.core = excerpt(row, window.core, focus);
      c.context = excerpt(row, window.context, focus);
      c.cost = c.core.cost;
    }
    candidates.push(c);
  }
  for (const b of blocks)
    for (const n of b.r.anchors) {
      if (typeof b.lines[n - 1] !== 'string') continue;
      const row = rowFor(b, n);
      if (!row.points.length) continue;
      const windows =
        row.fullCost > allowance + 48 ? columnWindows(row.text, row.points, allowance) : [];
      if (!windows.length) candidate(b, row, row.points);
      else {
        for (const w of windows) candidate(b, row, w.points, w);
        const lineOnly = row.points.filter((p) => p.column == null);
        if (lineOnly.length) candidate(b, row, lineOnly);
        // A line-only observation cannot be attributed to someone else's column.
        // It earns coverage when there is space to promote the line in full.
      }
    }
  function novelty(values, covered) {
    let n = 0;
    for (const v of values) if (!covered.has(v)) n++;
    return n;
  }
  const centres = [],
    pending = new Set(candidates);
  for (;;) {
    let best,
      bestTier = Infinity,
      bestGain = -1;
    for (const c of pending) {
      if (c.row.full) continue;
      const cost = c.cost - (c.core ? 0 : c.row.pieceBytes) + (c.b.written ? 0 : c.b.headerBytes);
      if (used + cost > budget) continue;
      const groups = novelty(c.owners, owners),
        layers = novelty(c.roles, roles);
      if (c.tier > 3 && !groups && !layers) continue;
      const gain = (1 + 4 * groups + 2 * layers) / Math.max(1, cost);
      if (c.tier < bestTier || (c.tier === bestTier && gain > bestGain)) {
        best = c;
        bestTier = c.tier;
        bestGain = gain;
      }
    }
    if (!best) break;
    pending.delete(best);
    if (best.core ? includePiece(best, best.core) : includeFull(best.b, best.row.n)) centres.push(best);
  }
  for (let distance = 1; distance <= 2; distance++)
    for (const { b, row } of centres) {
      includeFull(b, row.n - distance);
      includeFull(b, row.n + distance);
    }
  // First cover the strongest independent observations. Spend spare bytes on
  // complete source where possible, then on more context around partial lines.
  for (const c of centres) if (c.core) includeFull(c.b, c.row.n);
  for (const c of centres) if (c.context) includePiece(c, c.context);

  const windows = new Map();
  if (diagnostic)
    for (const { b, row } of centres) {
      if (!windows.has(b)) windows.set(b, new Set());
      const points = windows.get(b),
        n = row.n;
      if (b.r.last - b.r.first < 24) {
        for (let i = b.r.first; i <= b.r.last; i++) points.add(i);
      } else {
        points.add(n);
        for (let d = 1; d <= 8; d++) {
          if (n - d >= b.r.first) points.add(n - d);
          if (n + d <= b.r.last) points.add(n + d);
        }
      }
    }
  const visit = (diagnostic ? [...windows.keys()] : blocks).toSorted((a, b) => a.tier - b.tier);
  for (const b of visit) {
    if (diagnostic) {
      b.order = [...windows.get(b)];
      continue;
    }
    if (b.available) {
      b.order = b.available.filter((n) => n >= b.r.first && n <= b.r.last);
      continue;
    }
    const pts = new Set([...b.r.anchors, b.r.first, b.r.last]);
    for (let d = 1; d <= 80; d++)
      for (const n of b.r.anchors) {
        if (n - d >= b.r.first) pts.add(n - d);
        if (n + d <= b.r.last) pts.add(n + d);
      }
    if (b.r.reasons.includes('Selected whole file')) {
      // Even the shortest numbered line costs four bytes. Bound scheduling
      // independently of a selected file's total number of lines.
      const limit = Math.min(
        b.r.last,
        b.r.first + Math.floor(budget / (4 * Math.max(1, visit.length))),
      );
      for (let n = b.r.first; n <= limit; n++) pts.add(n);
    }
    b.order = [...pts];
  }
  const longest = Math.max(0, ...visit.map((b) => b.order.length));
  for (let i = 0; i < longest && used + 5 <= budget; i++)
    for (const b of visit) if (i < b.order.length) includeFull(b, b.order[i]);

  const parts = [intro],
    inlineRanges = [],
    inlineFragments = [];
  let count = 0,
    partialLines = 0;
  for (const b of visit) {
    if (!b.written) continue;
    parts.push(b.head);
    let range;
    for (const r of [...b.rows.values()]
      .filter((r) => r.full || r.pieces.size)
      .sort((a, b) => a.n - b.n)) {
      const spans = [];
      for (const p of [...r.pieces.values()].sort((a, b) => a.start - b.start)) {
        const prev = spans.at(-1);
        if (prev && prev.end === p.start) prev.end = p.end;
        else spans.push({ ...p });
      }
      if (r.full || (spans.length === 1 && spans[0].start === 0 && spans[0].end === r.text.length)) {
        parts.push(r.n + ' | ' + r.text + '\n');
        if (range && r.n === range.last + 1) range.last = r.n;
        else {
          range = { file: b.r.file, hash: b.r.hash, first: r.n, last: r.n };
          inlineRanges.push(range);
        }
        if (!r.full) credit(r.points);
        count++;
      } else {
        range = null;
        partialLines++;
        for (const { start, end, focusColumn } of spans) {
          parts.push(lineHeader(r.n, start, end, r.text.length) + r.text.slice(start, end) + '\n');
          inlineFragments.push({
            file: b.r.file,
            hash: b.r.hash,
            line: r.n,
            column: start + 1,
            endColumn: end + 1,
            focusColumn,
          });
        }
      }
    }
  }
  const allTraces = new Set(anchors.flatMap((s) => s.traces));
  const failures = new Set(anchors.filter((s) => s.terminal).map(site));
  const capturedTraces = new Set(),
    capturedSites = new Set();
  for (const s of captured) {
    for (const t of s.traces ?? (s.trace ? [s.trace] : [])) capturedTraces.add(t);
    if (s.terminal) capturedSites.add(site(s));
  }
  const incomplete = capturedTraces.size > allTraces.size || capturedSites.size > failures.size;
  const evidence = capturedTraces.size
    ? {
        ...(diagnostic && { inlineScope: 'failure and its recorded context' }),
        ...(incomplete && {
          capturedTraces: capturedTraces.size,
          capturedFailureSites: capturedSites.size,
        }),
        sourceBackedTraces: allTraces.size,
        inlineTraces: traces.size,
        verifiedFailureSites: failures.size,
        inlineFailureSites: terminal.size,
      }
    : undefined;
  const inlineMembers = [...owners]
    .filter((key) => key.startsWith('member/'))
    .map((key) => Number(key.slice(7)));
  return {
    content: parts.join(''),
    count,
    partialLines,
    evidence,
    inlineRanges,
    inlineFragments,
    inlineMembers,
  };
}
