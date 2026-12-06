import { prepareTables } from './table-evidence.js';
import { documentedExamples, focusedAnswerEvidence } from './symbol-evidence.js';
import { ProposalPrivacy } from '../security/proposal-privacy.js';
import { requestWords, wholeFileRows } from './whole-file.js';
import { validPreviewBatch } from './selection-attachments.js';
import { sourceMedia } from '../studio/source-media.js';
import { workflowRoots } from './action-tree.js';
import { projectPath } from './project-path.js';
import { WorkingSources } from './working-sources.js';
import { SelectionTrails } from './selection-trails.js';
import { SourceContinuity } from './source-continuity.js';
import { fitUtf8 } from './source-windows.js';
import { maskedText } from '../security/credentials.js';
import { distinctAnchors, packSource } from './evidence-budget.js';
import { LinkedWork } from '../linked-work.js';
import { interactionEvidence } from './execution-evidence.js';
import { pythonDeclarations } from './python-symbols.js';
import { randomBytes } from 'node:crypto';
import { declarations } from './symbols.js';
import { fileLimit, linesOf, readText, sourceName, verifiedText } from './files.js';
import { query } from '../queries.js';

const measures = [4096, 12288, 32768];
const size = (text) => Buffer.byteLength(text, 'utf8');
const oneLine = (s) =>
  String(s)
    .replace(/[\x00-\x1f\x7f]/g, ' ')
    .slice(0, 170);

export function selectionSeeds(p, selection, note, sourceLines = new Map(), onScope) {
  const store = p.archive?.store;
  let explorer;
  const resolve = () =>
    resolveSelection(
      p,
      selection,
      note,
      sourceLines,
      () => (explorer ??= new LinkedWork(store)),
      onScope,
    );
  return store && ['interaction', 'workflow', 'group'].includes(selection?.kind)
    ? store.readSnapshot(resolve)
    : resolve();
}

function resolveSelection(p, selection, note, sourceLines, explore, onScope, grouped = false) {
  if (selection?.kind === 'file') {
    const file = projectPath(selection.file),
      meta = p.snapshot.files.get(file);
    if (!meta || selection.captureHash !== meta.hash)
      throw Error('This file selection belongs to another capture. Open ' + file + ' again.');
    const media = sourceMedia(file, meta);
    const asset = !!media || !!selection.referenceOnly || meta.sqlite || meta.size > fileLimit;
    const readable = !asset || (media?.mime === 'image/svg+xml' && meta.size <= fileLimit);
    const line = selection.line,
      column = selection.column;
    if (
      (line !== undefined && (!Number.isSafeInteger(line) || line < 1)) ||
      (column !== undefined && (!line || !Number.isSafeInteger(column) || column < 1))
    )
      throw Error('Choose a valid position in the selected file.');
    return {
      title: file,
      seeds: readable
        ? [
            {
              file,
              anchor: line ?? 1,
              column,
              focusHash: line ? meta.hash : undefined,
              wholeFile: true,
              reason: 'Selected whole file',
              depth: 0,
              follow: false,
            },
          ]
        : [],
      facts: [(readable ? 'Selected whole file · ' : 'Selected project file · ') + file],
      ...(asset && {
        fileAssets: [
          {
            file,
            hash: meta.hash,
            bytes: meta.size,
            kind: media?.kind ?? 'file',
            ...(media && { mime: media.mime }),
            ...(selection.visualId && { visualId: selection.visualId }),
          },
        ],
      }),
    };
  }
  if (selection?.kind === 'endpoint') {
    const route = p.run?.api?.routes.find(
      (r) =>
        r.path === selection.path &&
        r.methods.join(' / ') === selection.method &&
        r.source &&
        r.source.file === selection.file &&
        r.source.line === selection.line &&
        r.source.hash === selection.captureHash,
    );
    if (!route)
      throw Error('The registered endpoint changed. Choose it again in the running application.');
    const { file, line, hash } = route.source;
    const basis = resolveSelection(
      p,
      { kind: 'source', file, line, captureHash: hash },
      note,
      sourceLines,
      explore,
      onScope,
    );
    const name = selection.method + ' ' + route.path;
    return {
      title: name,
      seeds: basis.seeds.map((s) => ({ ...s, reason: 'Registered handler', layer: 'server' })),
      facts: ['Registered endpoint · ' + oneLine(name), 'Registered handler · ' + file + ':' + line],
    };
  }
  if (selection?.kind === 'control') {
    if (
      selection.framework !== 'Flet' ||
      !Array.isArray(selection.handlers) ||
      selection.handlers.length > 8
    )
      throw Error('Choose a live application control again.');
    const seeds = [],
      facts = [];
    const include = (loc, reason, layer) => {
      const meta = p.snapshot.files.get(loc?.file);
      if (!meta || meta.hash !== loc.hash || !Number.isSafeInteger(loc.line) || loc.line < 1)
        throw Error('The control source changed. Open its current declaration.');
      if (!sourceLines.has(loc.file))
        sourceLines.set(loc.file, linesOf(verifiedText(p.snapshot.root, loc.file, meta.hash)).length);
      if (loc.line > sourceLines.get(loc.file)) throw Error('The control source line is unavailable.');
      seeds.push({ file: loc.file, anchor: loc.line, reason, layer });
      facts.push(reason + ' · ' + loc.file + ':' + loc.line);
    };
    include(selection.source, 'Live control declaration', 'ui');
    for (const h of selection.handlers) include(h, 'Bound ' + oneLine(h.event) + ' handler', 'server');
    return { title: oneLine(selection.label), seeds, facts };
  }
  if (selection?.kind === 'workflow') {
    const ids = selection.traceIds;
    if (selection.incomplete)
      note('Some preview events could not be saved. The workflow includes confirmed steps only.');
    if (selection.limited) note('The recorder kept its first 64 steps. Later steps were omitted.');
    if (
      typeof selection.id !== 'string' ||
      !Array.isArray(ids) ||
      !ids.length ||
      ids.length > 64 ||
      new Set(ids).size !== ids.length
    )
      throw Error('Choose a complete recorded workflow.');
    const steps = ids
      .map((id) => {
        const trace = query('get_trace', p.archive.store, { traceId: id });
        const roots = workflowRoots(trace, selection.id);
        if (roots.length > 1)
          throw Error('This trace contains multiple workflow roots. Record the step again.');
        const [root] = roots;
        if (!root)
          throw Error('A workflow step is unavailable in this archive. Record the workflow again.');
        const leaf = { kind: 'interaction', traceId: id };
        const basis = interactionEvidence(trace, leaf, p.snapshot, note, root, explore, onScope);
        return { ...basis, selection: leaf, label: root.stepLabel || basis.title, start: root.start };
      })
      .sort((a, b) => a.start.length - b.start.length || a.start.localeCompare(b.start));
    const { seeds, facts } = groupedBasis(steps);
    const recordings = steps.map((s) => s.recording);
    const recording = {
      operations: recordings.reduce((n, r) => n + r.operations, 0),
      errors: recordings.reduce((n, r) => n + r.errors, 0),
      failures: recordings.flatMap((r) => r.failures).slice(0, 12),
      failureSites: recordings.flatMap((r) => r.failureSites).slice(0, 12),
      layers: [...new Set(recordings.flatMap((r) => r.layers))],
      steps: steps.map((s) => ({
        label: s.label,
        traceId: s.selection.traceId,
        layers: s.recording.layers,
        operations: s.recording.operations,
        path: s.recording.branch,
        also: s.recording.also,
        ...(s.recording.background && { background: s.recording.background }),
        locations: [...new Set(s.seeds.map((r) => r.file + ':' + r.anchor))].slice(0, 8),
      })),
    };
    return { title: steps.length + '-step workflow', seeds, facts, recording };
  }
  if (selection?.kind === 'group') {
    if (!Array.isArray(selection.items) || !selection.items.length)
      throw Error('Select at least one item for this request.');
    const cache = new Map(),
      members = [];
    for (const item of selection.items) {
      const leaf = item?.selection;
      if (
        !leaf ||
        !['file', 'source', 'interaction', 'relation', 'workflow', 'control', 'endpoint'].includes(
          leaf.kind,
        )
      )
        throw Error('Choose a source, recording or table for each item.');
      const key = JSON.stringify(leaf);
      if (
        item.batch !== undefined &&
        (!validPreviewBatch(item.batch) || !['source', 'interaction', 'control'].includes(leaf.kind))
      )
        throw Error('The preview group is invalid. Choose its controls again.');
      if (!cache.has(key))
        cache.set(key, resolveSelection(p, leaf, note, sourceLines, explore, onScope, true));
      const basis = cache.get(key);
      members.push({
        ...basis,
        selection: leaf,
        label: oneLine(item.label || basis.title),
        pickId: item.pickId,
        ...(item.batch && { batch: item.batch }),
      });
    }
    return groupedBasis(members);
  }
  const { snapshot } = p,
    seeds = [],
    facts = [];
  let title, recording;
  if (selection.kind === 'source') {
    const { file, line } = selection;
    if (selection.origin === 'located') {
      const { workingHash, column, choiceId } = selection;
      if (
        !sourceName.test(projectPath(file)) ||
        !/^[a-f0-9]{64}$/.test(workingHash) ||
        !/^[a-f0-9]{24}$/.test(choiceId) ||
        !Number.isSafeInteger(line) ||
        line < 1 ||
        (column !== undefined && (!Number.isSafeInteger(column) || column < 1))
      )
        throw Error('Choose a current source location.');
      return {
        title: file + ' · line ' + line,
        facts: [],
        seeds: [
          {
            file,
            anchor: line,
            column,
            workingHash,
            choiceId,
            reason: 'Location chosen for this request',
          },
        ],
      };
    }
    if (selection.origin === 'wording' && selection.workingHash) {
      if (
        !sourceName.test(projectPath(file)) ||
        !/^[a-f0-9]{64}$/.test(selection.workingHash) ||
        !Number.isSafeInteger(line) ||
        line < 1 ||
        !Number.isSafeInteger(selection.column) ||
        selection.column < 1
      )
        throw Error('Choose the wording again to refresh its location.');
      let live;
      try {
        live = readText(snapshot.origin, file, { singleLink: true });
      } catch {
        /* A removed or replaced working file has no current wording. */
      }
      const hash = selection.workingHash;
      const choice = selection.choiceId && /^[a-f0-9]{24}$/.test(selection.choiceId);
      if (live?.hash !== hash && !grouped && !choice)
        throw Error('This wording changed. Choose its current location again.');
      if (live?.hash === hash && selection.column > (linesOf(live.text)[line - 1]?.length ?? 0))
        throw Error('Choose the wording again to refresh its location.');
      return {
        title: file + ' · line ' + line,
        seeds: [
          {
            file,
            anchor: line,
            column: selection.column,
            workingHash: hash,
            ...(choice && { choiceId: selection.choiceId }),
            reason: 'Chosen current wording',
          },
        ],
        facts: choice ? ['Chosen wording at ' + file + ':' + line + ':' + selection.column] : [],
      };
    }
    if (!snapshot.files.has(file) || !Number.isInteger(line) || line < 1)
      throw new Error('Choose a captured source line.');
    const hash = snapshot.files.get(file).hash;
    if (selection.captureHash && selection.captureHash !== hash)
      throw Error(file + ' changed since selection. Pick this item again.');
    if (!sourceLines.has(file) || selection.origin === 'wording') {
      const rows = linesOf(verifiedText(snapshot.root, file, hash));
      sourceLines.set(file, rows.length);
      if (selection.origin === 'wording') {
        if (
          !Number.isSafeInteger(selection.column) ||
          selection.column < 1 ||
          !rows[line - 1] ||
          selection.column > rows[line - 1].length
        )
          throw Error('Choose the wording again to refresh its location.');
        facts.push('Chosen wording at ' + file + ':' + line + ':' + selection.column);
      }
    }
    if (line > sourceLines.get(file)) throw new Error('Line is outside the current source file.');
    title = file + ' · line ' + line;
    if (
      selection.column !== undefined &&
      (!Number.isSafeInteger(selection.column) || selection.column < 1)
    )
      throw Error('Choose a valid source column.');
    if (selection.origin === 'style-rule') {
      const r = p.run?.styles?.rules.find((r) => r.file === file && r.line === line && r.hash === hash);
      if (!r) throw Error('Choose a current stylesheet rule.');
      return {
        title: r.selector,
        seeds: [
          {
            file,
            anchor: line,
            first: line,
            last: r.last,
            depth: 0,
            reason: 'Selected stylesheet rule',
          },
        ],
        facts: [
          'Declared selector · ' + oneLine(r.selector),
          'Rule source · ' + file + ':' + line + '–' + r.last,
        ],
      };
    }
    const reason =
      selection.origin === 'template'
        ? 'Matched rendered markup'
        : selection.origin === 'diagnostic'
          ? 'Location reported by runtime'
          : 'Selected source';
    if (selection.origin === 'template')
      facts.push(
        'The rendered element matched authored template markup. Backend execution requires separate recorded evidence.',
      );
    seeds.push({ file, anchor: line, column: selection.column, reason });
  } else if (selection.kind === 'interaction') {
    const trace = query('get_trace', p.archive.store, { traceId: selection.traceId });
    const root =
      selection.rootSpanId &&
      trace.spans.find((s) => s.spanId === selection.rootSpanId && !s.parentId && s.layer === 'ui');
    if (selection.rootSpanId && !root)
      throw Error('The recorded action is no longer available. Choose it again.');
    return interactionEvidence(trace, selection, snapshot, note, root || undefined, explore, onScope);
  } else if (selection.kind === 'relation') {
    const table = p.run?.schema?.tables.find((t) => t.id === selection.table);
    if (!table) throw new Error('Select a relation from the running database.');
    title = (table.namespace ? table.namespace + '.' : '') + table.name;
    facts.push('Catalog ' + oneLine(title) + ' · ' + table.kind);
    for (const c of table.columns.slice(0, 32))
      facts.push(oneLine(c.name) + ' ' + oneLine(c.type) + (c.pk ? ' · primary key' : ''));
    for (const edge of (p.run.schema.edges ?? [])
      .filter((e) => e.from === table.id || e.to === table.id)
      .slice(0, 12))
      facts.push('Foreign key ' + oneLine(edge.from) + ' → ' + oneLine(edge.to));
    if (table.source) {
      seeds.push({
        file: table.source.file,
        anchor: table.source.line,
        reason: 'Declared SQL relation',
      });
      facts.push('Authored SQL declaration · ' + table.source.file + ':' + table.source.line);
      return { title: oneLine(title), seeds, facts };
    }
    const escaped = table.name.replace(/[.*+?^$()|[\]\\]/g, '\\$&');
    const definition = new RegExp(
      '^\\s*CREATE\\s+(?:OR\\s+REPLACE\\s+)?(?:TEMP(?:ORARY)?\\s+)?(?:TABLE|VIEW)\\s+(?:IF\\s+NOT\\s+EXISTS\\s+)?(?:[\\w"\\x60\\[\\]]+\\.)?["\\x60\\[]?' +
        escaped +
        '(?:["\\x60\\]]|(?=\\s|\\(|$))',
      'i',
    );
    for (const file of (p.run.target?.scripts ?? []).slice(0, 64)) {
      if (!snapshot.files.has(file) || snapshot.files.get(file).size > fileLimit) continue;
      const ls = linesOf(readText(snapshot.root, file).text);
      for (let i = 0; i < ls.length; i++)
        if (definition.test(ls[i])) seeds.push({ file, anchor: i + 1, reason: 'DDL text match' });
    }
    if (!seeds.length)
      note('The catalog identifies this relation. An authored definition was not located.');
  } else throw new Error('Unknown context selection.');
  return { seeds, title: oneLine(title), facts, recording };
}

export function groupedBasis(members) {
  // Give every selected item a first anchor before a long recording can use the location limit.
  const seeds = [],
    facts = [];
  let active = members
    .map((member, index) => ({ member, index }))
    .filter(({ member }) => member.seeds.length);
  for (let i = 0; active.length; i++) {
    const remaining = [];
    for (const entry of active) {
      seeds.push({ ...entry.member.seeds[i], member: entry.index });
      if (i + 1 < entry.member.seeds.length) remaining.push(entry);
    }
    active = remaining;
  }
  for (const [i, member] of members.entries()) {
    facts.push(i + 1 + '. ' + member.label + ' · ' + member.title);
    if (member.selection.kind === 'relation') facts.push(...member.facts.slice(0, 12));
  }
  return {
    title: members.length + ' selected items',
    members,
    seeds,
    facts,
    fileAssets: members.flatMap((m) => m.fileAssets ?? []),
  };
}

export function buildSelection(p, selection, budget = 12288, scope = 'related') {
  const notes = new Set(),
    note = (s) => notes.add(s);
  const basis = selectionSeeds(p, selection, note);
  return currentSelection(p, selection, budget, basis, [...notes], scope);
}
const directContexts = new WeakMap();
export function currentSelection(p, selection, budget, basis, notes, scope) {
  let context = directContexts.get(p.snapshot);
  if (!context) {
    context = { catalog: new WorkingSources(p.snapshot), trails: new SelectionTrails(p.snapshot) };
    directContexts.set(p.snapshot, context);
  }
  const snapshot = context.catalog.refresh({ extra: basis.seeds.map((s) => s.file) });
  const resolver = new SourceContinuity(p.snapshot, snapshot, undefined, p.sourceChoices);
  context.trails.begin(snapshot, resolver, p.sourceChoices);
  resolver.apply(basis, notes, selection, context.trails);
  const packet = assembleSelection(
    { ...p, snapshot, capture: p.snapshot },
    selection,
    budget,
    basis,
    notes,
    scope,
  );
  context.trails.stage(packet, { foreground: true, offers: false });
  context.trails.accept(packet.id);
  return packet;
}
export function assembleSelection(
  p,
  selection,
  budget,
  {
    seeds,
    title,
    facts,
    recording,
    purpose,
    continuity,
    capturedSeeds,
    fileAssets = [],
    taskText,
    readOnly,
    namedOwners = [],
    changeSites = [],
  },
  initialNotes,
  scope = 'related',
  excluded = new Set(),
) {
  if (!['related', 'direct'].includes(scope)) throw new Error('Choose a supported source scope.');
  if (budget !== 'auto' && !measures.includes(budget))
    throw new Error('Choose a supported source budget.');
  const notes = new Set(initialNotes),
    note = (s) => notes.add(s);
  const full = new Set(seeds.filter((s) => s.wholeFile).map((s) => s.file)),
    terms = requestWords(taskText);
  const docs = new Map(),
    unusable = new Set();
  function displayRows(file, display) {
    return full.has(file)
      ? wholeFileRows(
          display,
          terms,
          seeds.filter((a) => a.file === file).map((a) => a.anchor),
        )
      : { lines: linesOf(display) };
  }
  function document(file) {
    if (excluded.has(file)) return;
    if (docs.has(file)) return docs.get(file);
    if (unusable.has(file)) return;
    const meta = p.snapshot.files.get(file);
    try {
      if (!meta || meta.size > fileLimit) throw new Error();
      const text = verifiedText(p.snapshot.origin, file, meta.hash);
      const display = maskedText(text);
      const d = {
        file,
        hash: meta.hash,
        ...displayRows(file, display),
        marked: display !== text,
        ranges: [],
      };
      docs.set(file, d);
      return d;
    } catch {
      unusable.add(file);
      note('Withheld changed or unreadable source: ' + file);
      return;
    }
  }
  // Resolve whole-file intent independently of other selections in the same
  // file. A component and the whole file can share their first source position.
  const positioned = seeds.map((s) => {
    if (!s.wholeFile) return s;
    const d = document(s.file);
    if (!d)
      throw Error('Could not verify selected file ' + s.file + '. Open its current contents again.');
    if (
      s.focusHash === d.hash &&
      s.anchor <= d.lines.length &&
      (s.column === undefined || s.column <= (d.lines[s.anchor - 1]?.length ?? -1) + 1)
    )
      return s;
    return { ...s, anchor: d.preferred, column: undefined };
  });
  const anchors = distinctAnchors(positioned, 384, note);
  const current = anchors.filter((s) => {
    const d = document(s.file);
    if (!d || !Number.isSafeInteger(s.anchor) || s.anchor < 1 || s.anchor > d.lines.length)
      return false;
    if (
      s.column != null &&
      (!Number.isSafeInteger(s.column) ||
        s.column < 1 ||
        s.column > (d.lines[s.anchor - 1]?.length ?? -1) + 1)
    ) {
      note('Withheld a reported position outside the captured line in ' + s.file + '.');
      return false;
    }
    return true;
  });
  const extents = [
    ...declarations(
      p.snapshot,
      current.filter((s) => !s.wholeFile && !s.moduleHint),
      note,
      scope === 'related',
      p.capture,
    ),
    ...pythonDeclarations(
      p.snapshot,
      current.filter((s) => !s.wholeFile && !s.moduleHint),
      note,
      scope === 'related',
    ),
  ];
  const ranges = [...extents];
  for (const s of positioned.filter((x) => x.wholeFile)) {
    ranges.push({ ...s, first: 1, last: docs.get(s.file).lines.length, depth: 0 });
  }
  for (const s of current)
    if (
      !s.wholeFile &&
      !extents.some((e) => e.depth === (s.depth ?? 0) && e.file === s.file && e.anchor === s.anchor)
    )
      ranges.push({
        ...s,
        depth: s.depth ?? 0,
        first: s.first ?? (s.reason === 'DDL text match' ? s.anchor : Math.max(1, s.anchor - 5)),
        last: s.last ?? (s.reason === 'DDL text match' ? s.anchor : s.anchor + 7),
      });
  for (const r of ranges) {
    const d = document(r.file);
    if (!d) continue;
    d.ranges.push({
      first: r.first,
      last: Math.min(r.last, d.lines.length),
      anchor: r.anchor,
      reason: r.reason,
      depth: r.depth,
    });
  }
  const used = [...docs.values()].filter((d) => d.ranges.length);
  const privacySources = used.filter((d) => d.marked).map((d) => d.file);
  let privacy;
  if (used.length > 1 && privacySources.length) {
    privacy = new ProposalPrivacy();
    for (const file of privacySources) {
      const d = docs.get(file);
      privacy.observe(verifiedText(p.snapshot.origin, file, d.hash), d.hash);
    }
    // Conceal entire verified documents before whole-file ranking or excerpt clipping.
    // A selected support record can establish that an unlabeled value in its neighbour is private.
    if (privacy.active)
      for (const d of used) {
        const safe = privacy.conceal(maskedText(verifiedText(p.snapshot.origin, d.file, d.hash)));
        Object.assign(d, displayRows(d.file, safe));
      }
  }
  const ledger = [];
  for (const d of docs.values()) {
    const sorted = d.ranges.sort((a, b) => a.first - b.first || a.depth - b.depth);
    const merged = [];
    for (const r of sorted) {
      const prev = merged.at(-1);
      if (prev && r.first <= prev.last) {
        prev.last = Math.max(prev.last, r.last);
        const direct = r.depth < prev.depth;
        if (!prev.anchors.includes(r.anchor))
          direct ? prev.anchors.unshift(r.anchor) : prev.anchors.push(r.anchor);
        if (r.reason === 'Selected whole file' && prev.reasons[0] !== r.reason) {
          prev.reasons = prev.reasons.filter((x) => x !== r.reason);
          prev.reasons.unshift(r.reason);
        }
        if (!prev.reasons.includes(r.reason))
          direct ? prev.reasons.unshift(r.reason) : prev.reasons.push(r.reason);
        prev.depth = Math.min(prev.depth, r.depth);
      } else
        merged.push({
          first: r.first,
          last: r.last,
          anchors: [r.anchor],
          depth: r.depth,
          reasons: [r.reason],
        });
    }
    for (const r of merged) ledger.push({ file: d.file, hash: d.hash, ...r });
  }
  ledger.sort((a, b) => a.depth - b.depth || a.file.localeCompare(b.file, 'en') || a.first - b.first);
  const diagnostic =
    budget === 'auto' && purpose === 'diagnose' && current.some((s) => s.terminal || s.tier === 1);
  if (budget === 'auto') {
    // Measure the verified ranges themselves. Long source files alone do not warrant a larger prompt.
    // A suggested import must not inflate the allowance for every existing source file.
    const established = new Set(
      ranges.filter((r) => !r.moduleHint || r.strongSymbol).map((r) => r.file),
    );
    const files = established.size;
    const layers = new Set(current.map((s) => s.layer).filter(Boolean)).size;
    const ceiling = Math.min(
      32768,
      4096 +
        Math.min(6, Math.max(0, files - 1)) * 1536 +
        Math.min(4, layers) * 2048 +
        (recording?.errors ? 4096 : 0),
    );
    let demand = size(['TraceCode selection · ' + title, ...facts].join('\n')) + 256;
    for (const r of ledger) {
      if (!established.has(r.file)) continue;
      demand += size(r.file + r.reasons[0]) + 16;
      const d = docs.get(r.file),
        lines = d.lines;
      if (d.available) {
        for (const n of d.available) {
          if (n >= r.first && n <= r.last) demand += size(lines[n - 1]) + String(n).length + 4;
          if (demand >= ceiling) break;
        }
      } else
        for (let n = r.first; n <= r.last && demand < ceiling; n++)
          demand += size(lines[n - 1]) + String(n).length + 4;
      if (demand >= ceiling) break;
    }
    budget = Math.min(ceiling, Math.max(1024, Math.ceil(demand / 512) * 512));
  }
  let intro = ['TraceCode selection · ' + title, ...facts].join('\n');
  if (privacy) intro = privacy.conceal(intro);
  if (size(intro) > budget / 3) {
    const titleLine = intro.split('\n', 1)[0];
    const cap = Math.floor(budget / 3);
    const lines = [
      size(titleLine) <= cap
        ? titleLine
        : titleLine.slice(0, fitUtf8(titleLine, 0, titleLine.length, cap - 3)) + '…',
    ];
    let kept = size(lines[0]);
    for (const fact of facts) {
      const cost = size(fact) + 1;
      if (kept + cost > budget / 3) break;
      lines.push(fact);
      kept += cost;
    }
    intro = lines.join('\n');
  }
  const { content, count, partialLines, evidence, inlineRanges, inlineFragments, inlineMembers } =
    packSource(ledger, docs, current, intro, budget, diagnostic, capturedSeeds ?? seeds);
  const identifiedLines = ledger.reduce((n, r) => n + r.last - r.first + 1, 0);
  if (selection.kind === 'group') {
    const coveredMembers = new Set(inlineMembers),
      assets = new Set(fileAssets.map((a) => a.file));
    const omitted = selection.items
      .map((_, i) => i)
      .filter(
        (i) =>
          !coveredMembers.has(i) &&
          !(
            selection.items[i].selection.kind === 'file' &&
            assets.has(selection.items[i].selection.file)
          ),
      );
    if (omitted.length)
      note(
        'Selected items with no inline source: ' +
          omitted.map((i) => i + 1).join(', ') +
          '. Check their listed locations or recordings before making changes.',
      );
  }
  if (partialLines)
    note(
      'Long-line excerpts show line:start..end. Columns are one-based UTF-16 positions and the end is exclusive.',
    );
  if (count < identifiedLines)
    note('Additional identified source is available through read_selection_source.');
  const relationships = changeSites
    .filter((s) => {
      const owner = docs.get(s.file),
        use = docs.get(s.evidenceFile);
      if (
        !owner ||
        !use ||
        owner.marked ||
        use.marked ||
        (privacy && [s.file, s.evidenceFile, s.name].some((v) => privacy.conceal(v) !== v))
      )
        return false;
      return (
        ledger.some(
          (r) =>
            r.file === s.file && r.hash === owner.hash && r.first <= s.anchor && r.last >= s.anchor,
        ) &&
        ledger.some(
          (r) =>
            r.file === s.file &&
            r.hash === owner.hash &&
            r.first <= s.declaration &&
            r.last >= s.declaration,
        ) &&
        ledger.some(
          (r) =>
            r.file === s.evidenceFile &&
            r.hash === use.hash &&
            r.first <= s.evidenceLine &&
            r.last >= s.evidenceLine,
        )
      );
    })
    .map((s) => ({
      file: s.file,
      line: s.declaration,
      name: s.name,
      reference: s.evidenceFile,
      referenceLine: s.evidenceLine,
      link: s.link,
    }));
  const examples = documentedExamples(namedOwners, docs, ledger, privacy, inlineRanges);
  const tables = readOnly
    ? prepareTables(taskText, ledger, docs, p.snapshot, verifiedText, privacy)
    : [];
  const sourceFiles = [...p.snapshot.files].filter(([file, m]) => sourceName.test(file) && !m.sqlite);
  return {
    id: randomBytes(8).toString('hex'),
    project: p.id,
    title,
    selection,
    scope,
    budget,
    content,
    ...(current.some((s) => s.strongSymbol) && {
      answerEvidence: focusedAnswerEvidence(docs, ledger, inlineRanges, current, content),
    }),
    inlineRanges,
    ...(tables.length && { tables }),
    ...(examples.length && { examples }),
    ...(relationships.length && { relationships }),
    ...(inlineFragments.length && { inlineFragments }),
    ledger,
    ...(privacySources.length && { privacySources }),
    ...(full.size && { wholeFiles: [...full] }),
    ...(fileAssets.length && { fileAssets }),
    notes: [...notes],
    ...(continuity && { continuity }),
    metrics: {
      ...(evidence && { evidence }),
      bytes: size(content),
      lines: count,
      ...(partialLines && { partialLines }),
      identifiedLines,
      files: new Set(ledger.map((r) => r.file)).size,
      projectFiles: sourceFiles.length,
      projectBytes: sourceFiles.reduce((n, [, m]) => n + m.size, 0),
    },
  };
}
