import { clockDisplayPrecision } from './request-language.js';
import { attachmentGroups } from './selection-attachments.js';
import { tableLines } from './table-evidence.js';
import { ProposalPrivacy } from '../security/proposal-privacy.js';
import { assertPublicPath } from '../security/private-paths.js';
import { reasoningLines } from '../reasoning/project-context.js';
import { fitUtf8, splitCharacter, lineHeader } from './source-windows.js';
import { maskedText } from '../security/credentials.js';
import { performanceLines } from './performance-evidence.js';
import { backgroundSummary } from './background-summary.js';
import { workflowSummary } from './workflow-summary.js';
import {
  readdirSync,
  readFileSync,
  writeFileSync,
  linkSync,
  unlinkSync,
  renameSync,
  existsSync,
} from 'node:fs';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { McpServer, ResourceTemplate } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import pkg from '../../package.json' with { type: 'json' };
import { fileLimit, linesOf, verifiedText, verifyAsset } from './files.js';

const id = z.string().regex(/^[0-9a-f]{16}$/);
export function manifest(dir, revision) {
  if (!/^[0-9a-f]{16}$/.test(revision)) throw new Error('Unknown selection revision.');
  const item = JSON.parse(readFileSync(path.join(dir, revision + '.json'), 'utf8'));
  for (const file of new Set(
    [
      ...(item.packet?.ledger ?? []),
      ...(item.packet?.fileAssets ?? []),
      ...(item.selectedVisuals ?? []),
    ].map((r) => r.file),
  ))
    assertPublicPath(item.root, file);
  return item;
}
function selectionPrivacy(root, packet) {
  const privacy = new ProposalPrivacy();
  const allowed = new Map((packet.ledger ?? []).map((row) => [row.file, row.hash]));
  for (const file of new Set(packet.privacySources ?? [])) {
    if (!allowed.has(file)) throw Error('The private source is outside this selection.');
    privacy.observe(verifiedText(root, file, allowed.get(file)), allowed.get(file));
  }
  return privacy;
}
export function packetRead(dir, revision) {
  const { packet, root, task } = manifest(dir, revision);
  for (const [file, hash] of new Map(packet.ledger.map((r) => [r.file, r.hash])))
    verifiedText(root, file, hash);
  writeFileSync(path.join(dir, revision + '.read'), '1', { mode: 0o600 });
  const text = formatHandoff(packet, task);
  const evidence = packet.brief?.reference
    ? text + '\nRead the attached image with get_selection_image, revision ' + revision + '.'
    : text;
  const files = packet.fileAssets?.filter((v) => v.visualId) ?? [];
  const media = files.length
    ? '\nRetrieve each captured file preview with get_selection_image using this revision and the selected file path.'
    : '';
  return evidence + media + completionInstruction(revision);
}
export function completionInstruction(revision) {
  return (
    '\nWhen this request is finished, call tracecode_selection finish_request with revision ' +
    revision +
    ', a short summary and the checks actually performed. This gives the user a before-and-after review in TraceCode.'
  );
}
export function recordCompletion(dir, revision, summary, checks) {
  manifest(dir, revision);
  const file = path.join(dir, revision + '.done'),
    tmp = file + '.' + randomUUID();
  try {
    writeFileSync(
      tmp,
      JSON.stringify({
        summary: summary.slice(0, 1800),
        checks: checks.slice(0, 8).map((s) => s.slice(0, 240)),
      }),
      { flag: 'wx', mode: 0o600 },
    );
    try {
      linkSync(tmp, file);
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
    }
  } finally {
    try {
      unlinkSync(tmp);
    } catch (e) {
      if (e.code !== 'ENOENT') throw e;
    }
  }
  return 'Completion recorded. TraceCode will show the user the saved result.';
}
export function formatHandoff(packet, task, selfContained = false, { answerOnly = false } = {}) {
  let used = 0;
  const notes = [];
  for (const n of packet.notes) {
    const bytes = Buffer.byteLength(n);
    if (used + bytes > 2048) break;
    notes.push(
      'Coverage · ' +
        (selfContained && n.includes('read_selection_source')
          ? selfContained === 'chat'
            ? 'For more source, read_file accepts a line and a starting column in the working project.'
            : 'Only the supplied excerpts are available for this answer.'
          : n),
    );
    used += bytes;
  }
  if (notes.length < packet.notes.length)
    notes.push('Additional coverage notes are shown in TraceCode.');
  const supplemental = packet.examples ?? [];
  const display = (r) => r.file + ':' + r.line + ' | ' + r.text;
  const actual = supplemental.filter((r) => r.kind === 'return').map(display),
    examples = supplemental.filter((r) => r.kind !== 'return').map(display);
  const exampleLines = [
    ...(actual.length ? ['Implementation return paths', ...actual] : []),
    ...(examples.length ? ['Documented input and output examples', ...examples] : []),
  ];
  const brief = packet.brief,
    sections = ['User task', task],
    clockPrecision = brief?.readOnly ? clockDisplayPrecision(task) : null;
  if (clockPrecision) sections.push(clockPrecision);
  if (
    answerOnly &&
    selfContained === 'chat' &&
    brief?.readOnly &&
    packet.selection?.kind === 'project' &&
    !packet.continuity &&
    !packet.fileAssets?.length &&
    !brief.previousRequest &&
    !brief.recording &&
    !brief.performance &&
    !brief.reasoning &&
    !brief.reference &&
    !brief.appearance &&
    !brief.members
  ) {
    return maskedText(
      [
        task,
        brief.outcome && 'Requested check: ' + brief.outcome,
        clockPrecision,
        packet.securityBrief && 'Local security guidance: ' + packet.securityBrief,
        ...tableLines(packet.tables),
        ...exampleLines,
        packet.tables?.length
          ? 'Verified source excerpts. Use whole-file measurements for totals.'
          : 'Verified source',
        packet.answerEvidence || packet.content,
        ...notes,
      ]
        .filter(Boolean)
        .join('\n\n'),
    );
  }
  if (packet.wholeFiles?.length) {
    sections.push('Files selected by the user');
    for (const file of packet.wholeFiles) {
      const range = packet.ledger.find(
        (r) => r.file === file && r.reasons.includes('Selected whole file'),
      );
      if (range) sections.push(file + ' · complete file, lines 1–' + range.last);
    }
    sections.push(
      selfContained === 'chat'
        ? 'Use read_file to read any remaining lines of these files.'
        : selfContained
          ? 'Only the excerpts below are included in this message.'
          : 'Use read_selection_source to page through any remaining lines.',
    );
  }
  if (packet.fileAssets?.length)
    for (const asset of packet.fileAssets)
      sections.push(
        'Selected ' +
          asset.kind +
          ' · ' +
          asset.file +
          ' · ' +
          asset.bytes +
          ' bytes' +
          (asset.visualId
            ? asset.kind === 'video'
              ? ' · sampled video frames attached'
              : ' · image preview attached'
            : ' · project file reference only'),
      );
  if (packet.continuity) {
    sections.push('', 'Selection after project edits');
    let locationBytes = 0,
      shown = 0;
    for (const loc of packet.continuity.locations) {
      const earlier = [loc.file, loc.line, loc.column].filter((v) => v !== undefined).join(':');
      const current = [loc.currentFile, loc.currentLine, loc.currentColumn]
        .filter((v) => v !== undefined)
        .join(':');
      const line =
        'Earlier ' +
        earlier +
        (loc.via
          ? ' → last verified ' +
            [loc.via.file, loc.via.line, loc.via.column].filter((v) => v !== undefined).join(':')
          : '') +
        ' → ' +
        (loc.currentFile
          ? 'current ' + current + ' (' + (loc.renamed ? 'renamed ' : '') + loc.method + ')'
          : 'unresolved. Choose the item again before editing it.');
      locationBytes += Buffer.byteLength(line) + 1;
      if (locationBytes > 1536) break;
      sections.push(line);
      shown++;
    }
    const remaining = packet.continuity.matched + packet.continuity.unresolved - shown;
    if (remaining) sections.push(remaining + ' more changed selection locations.');
    sections.push(
      'Runtime and visual observations describe the captured version. Current source excerpts are identified by their working revision.',
    );
  }
  if (brief) {
    sections.push(
      '',
      'Focus · ' +
        brief.title +
        (brief.choice === 'auto' ? ' (inferred from this request and its evidence)' : ' (selected)'),
    );
    if (brief.outcome) sections.push('User’s success check · ' + brief.outcome);
    if (brief.previousRequest)
      sections.push(
        'Follow-up to version ' + brief.previousRequest.version + ' · ' + brief.previousRequest.task,
      );
    function workflowSteps(r) {
      if (!r?.steps) return;
      sections.push(...workflowSummary(r.steps));
    }
    workflowSteps(brief.recording);
    sections.push(...reasoningLines(brief.reasoning));
    sections.push(...performanceLines(brief.performance));
    const coverage = packet.metrics?.evidence;
    if (coverage) {
      const total = coverage.capturedTraces ?? coverage.sourceBackedTraces,
        sites = coverage.capturedFailureSites ?? coverage.verifiedFailureSites;
      const kind = coverage.capturedTraces === undefined ? 'verified' : 'captured';
      if (total > 1 || sites)
        sections.push(
          'Inline source covers ' +
            coverage.inlineTraces +
            ' of ' +
            total +
            ' recordings with ' +
            kind +
            ' locations' +
            (sites
              ? ' and ' + coverage.inlineFailureSites + ' of ' + sites + ' ' + kind + ' failure sites.'
              : '.'),
        );
    }
    if (brief.members) {
      const recorded = new Map(),
        movements = new Map(packet.continuity?.items?.map((item) => [item.index, item]));
      sections.push('', 'Selected items · ' + brief.members.length);
      if (brief.members.some((member) => member.batch)) {
        for (const group of attachmentGroups(brief.members))
          if (group.kind === 'group')
            sections.push(
              'Preview group ' +
                group.number +
                ' · selected items ' +
                group.indexes.map((i) => i + 1).join(', '),
            );
      }
      for (const [i, m] of brief.members.entries()) {
        const movement = movements.get(i);
        const src =
          movement?.current ?? m.location ?? (m.selection.kind === 'source' ? m.selection : null);
        sections.push(
          i +
            1 +
            '. ' +
            m.label +
            ' · ' +
            (movement?.unresolved
              ? 'current source unresolved'
              : src
                ? src.file + ':' + src.line + (src.column ? ':' + src.column : '')
                : m.title),
        );
        if (m.bindings) sections.push(...m.bindings);
        if (m.evidence === 'ancestor') sections.push('Source belongs to the enclosing element.');
        if (m.selection.traceId) sections.push('Trace ' + m.selection.traceId);
        if (m.appearance) {
          const v = m.appearance;
          sections.push(
            'Measured ' +
              v.tag +
              ' · viewport ' +
              v.viewport.join(' × ') +
              ' CSS px · element ' +
              v.box.join(' × ') +
              ' CSS px',
            ...Object.entries(v.css).map(([k, value]) => k + ' = ' + value),
          );
        }
        for (const s of m.styles ?? [])
          sections.push('Matched style ' + s.selector + ' · ' + s.file + ':' + s.first + '–' + s.last);
        if (m.recording) {
          const key = JSON.stringify(m.selection);
          if (recorded.has(key)) sections.push('Shares the recording of item ' + recorded.get(key));
          else {
            recorded.set(key, i + 1);
            const r = m.recording;
            workflowSteps(r);
            sections.push(
              'Recorded path · ' +
                r.operations +
                ' operations · ' +
                r.errors +
                ' reporting errors · ' +
                r.layers.join(', '),
              ...(m.path ?? []),
              ...r.failures.map((f) => 'Recorded failure · ' + f),
            );
            if (r.slowest)
              sections.push('Longest operation · ' + r.slowest.name + ' · ' + r.slowest.ms + ' ms');
          }
        }
      }
    }
    const v = brief.appearance;
    if (v)
      sections.push(
        'Measured in the selected preview · ' +
          v.tag +
          ' · viewport ' +
          v.viewport.join(' × ') +
          ' CSS px · element ' +
          v.box.join(' × ') +
          ' CSS px',
        ...Object.entries(v.css).map(([k, value]) => k + ' = ' + value),
      );
    const r = brief.recording;
    if (r)
      sections.push(
        ...(r.matched ? ['Matched recording · ' + r.matched + ' · ' + r.traceId] : []),
        'Recorded path · ' +
          r.operations +
          ' operations · ' +
          r.errors +
          ' reporting errors · ' +
          r.layers.join(', '),
        ...(r.slowest
          ? ['Longest recorded operation · ' + r.slowest.name + ' · ' + r.slowest.ms + ' ms']
          : []),
      );
    if (r?.branch?.length) sections.push('Observed branch · ' + r.branch.join(' → '));
    if (r?.also?.length) sections.push('Also observed · ' + r.also.join(' | '));
    sections.push(
      ...backgroundSummary([r, ...(brief.members ?? []).map((m) => m.recording)].filter(Boolean)),
    );
    if (r?.uncovered)
      sections.push(
        'Time outside recorded children · ' +
          r.uncovered.name +
          ' · ' +
          r.uncovered.ms +
          ' ms of elapsed time',
      );
    for (const s of r?.failureSites ?? [])
      if (s.relation === 'nearest verified caller')
        sections.push(
          'Source unavailable for ' +
            s.operation +
            ' · nearest verified caller ' +
            s.file +
            ':' +
            s.line +
            (s.column ? ':' + s.column : ''),
        );
    if (r?.failures?.length) sections.push(...r.failures.map((f) => 'Recorded failure · ' + f));
    if (brief.reference)
      sections.push(
        'User reference image · ' +
          brief.reference.name +
          ' · ' +
          brief.reference.width +
          ' × ' +
          brief.reference.height +
          ' px',
      );
    sections.push('Suggested verification · ' + brief.check);
    if (brief.candidates.some((c) => c.included && c.reason.startsWith('Request text match')))
      sections.push(
        'Text matches are suggested reading. Confirm their relevance in the implementation.',
      );
  }
  if (packet.securityBrief) sections.push('Local security guidance · ' + packet.securityBrief);
  sections.push(...tableLines(packet.tables), ...exampleLines);
  for (const r of packet.relationships ?? [])
    sections.push(
      'Static source reference · ' +
        r.reference +
        ':' +
        r.referenceLine +
        ' uses ' +
        r.name +
        ' · ' +
        r.file +
        ':' +
        r.line +
        ' (' +
        r.link +
        ')',
    );
  return maskedText([...sections, '', 'Selected evidence', packet.content, ...notes].join('\n'));
}
export function pasteHandoff(packet, task, revision) {
  let escaped = 0;
  const imageNote = packet.brief?.reference
    ? revision
      ? '\nRetrieve the attached image using tracecode_selection get_selection_image, revision ' +
        revision +
        '.'
      : '\nWhen using this copied preview outside TraceCode, attach the reference image separately.'
    : '';
  const text = (formatHandoff(packet, task) + imageNote)
    .replace(/\r\n?/g, '\n')
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/g, (ch) => {
      escaped++;
      return '\\u' + ch.charCodeAt(0).toString(16).padStart(4, '0');
    });
  return { text, escaped };
}

export function requestDelivery(packet, task, followup = false) {
  // A new terminal starts with an opaque reference. Keep project source and user wording off
  // process command lines. A complete, short follow-up fits in the native client's paste.
  if (
    !followup ||
    packet.brief?.reference ||
    packet.fileAssets?.some((a) => a.visualId) ||
    packet.metrics.lines < packet.metrics.identifiedLines
  )
    return 'mcp';
  const { text, escaped } = pasteHandoff(packet, task);
  return !escaped && Buffer.byteLength(text + completionInstruction('0'.repeat(16))) <= 4096
    ? 'paste'
    : 'mcp';
}
// Existing small requests retain the numbered text format. Larger requests
// return a reversible cursor into the same digest-checked range.
function readPage(dir, { revision, file, first, last, column = 1, endColumn, maxBytes = 32768 }) {
  const { packet, root } = manifest(dir, revision);
  if (
    !Number.isSafeInteger(first) ||
    !Number.isSafeInteger(last) ||
    first < 1 ||
    last < first ||
    last - first >= 120
  )
    throw Error('Read between 1 and 120 lines per request.');
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 256 || maxBytes > 32768)
    throw Error('Choose a source page budget between 256 and 32768 bytes.');
  const range = packet.ledger.find((r) => r.file === file && first >= r.first && last <= r.last);
  if (!range) throw Error('Choose lines inside one listed range.');
  const raw = verifiedText(root, file, range.hash),
    display = packet.privacySources?.length
      ? selectionPrivacy(root, packet).conceal(maskedText(raw))
      : maskedText(raw);
  const lines = linesOf(display),
    original = display === raw ? lines : linesOf(raw);
  const firstLine = lines[first - 1],
    lastLine = lines[last - 1];
  if (typeof firstLine !== 'string' || typeof lastLine !== 'string')
    throw Error('Choose lines inside the captured source.');
  const endAt = endColumn ?? lastLine.length + 1;
  function boundary(row, col) {
    return (
      Number.isSafeInteger(col) && col >= 1 && col <= row.length + 1 && !splitCharacter(row, col - 1)
    );
  }
  if (
    splitCharacter(original[first - 1], column - 1) ||
    splitCharacter(original[last - 1], endAt - 1) ||
    !boundary(firstLine, column) ||
    !boundary(lastLine, endAt) ||
    (first === last && endAt < column)
  )
    throw Error(
      'Choose columns within the requested lines, at the start of a character. The end column is exclusive.',
    );
  const rows = [];
  let size = Buffer.byteLength(file);
  for (let n = first; n <= last; n++) {
    const row = lines[n - 1],
      start = n === first ? column - 1 : 0,
      end = n === last ? endAt - 1 : row.length;
    const header = lineHeader(n, start, end, row.length);
    const cost = 1 + header.length + Buffer.byteLength(row.slice(start, end));
    rows.push({ n, row, start, end, header, cost });
    size += cost;
    if (size > maxBytes) break;
  }
  const parts = [file];
  const render = (r, stop) =>
    (stop === r.end ? r.header : lineHeader(r.n, r.start, stop, r.row.length)) +
    r.row.slice(r.start, stop);
  if (size <= maxBytes) {
    for (const r of rows) parts.push(render(r, r.end));
    return { text: parts.join('\n'), next: null };
  }
  function resume(n, col) {
    return { first: n, last, column: col, ...(endColumn !== undefined && { endColumn }), maxBytes };
  }
  const footer = (next) => 'Continue at first=' + next.first + ', column=' + next.column + '.';
  // The decimal width of the maximum UTF-16 position bounds every cursor.
  const reserve = 2 + footer(resume(last, fileLimit + 1)).length;
  let left = maxBytes - Buffer.byteLength(file) - reserve;
  let next;
  for (const r of rows) {
    if (r.cost <= left) {
      parts.push(render(r, r.end));
      left -= r.cost;
      continue;
    }
    const maxHeader = r.n + ':' + (r.start + 1) + '..' + (r.end + 1) + ' | ';
    let stop = fitUtf8(r.row, r.start, r.end, Math.max(0, left - 1 - maxHeader.length));
    if (splitCharacter(original[r.n - 1], stop)) stop--;
    if (stop > r.start) parts.push(render(r, stop));
    if (parts.length === 1)
      throw Error('Choose a larger byte budget to fit the file path and source coordinates.');
    next = resume(r.n, stop + 1);
    break;
  }
  return { text: parts.join('\n') + '\n\n' + footer(next), next };
}
export function readRange(dir, args) {
  return readPage(dir, args).text;
}
export async function serveSelection(dir) {
  const server = new McpServer({ name: 'tracecode_selection', version: pkg.version });
  const template = new ResourceTemplate('tracecode://selection/{revision}', {
    list: async () => ({
      resources: readdirSync(dir)
        .filter((f) => /^[0-9a-f]{16}\.json$/.test(f))
        .map((f) => ({
          uri: 'tracecode://selection/' + f.slice(0, -5),
          name: 'Selected evidence ' + f.slice(0, -5),
          mimeType: 'text/plain',
        })),
    }),
  });
  server.registerResource(
    'selected-source',
    template,
    { mimeType: 'text/plain', description: 'The user task and its verified source evidence.' },
    async (uri, vars) => ({
      contents: [
        { uri: uri.href, mimeType: 'text/plain', text: packetRead(dir, String(vars.revision)) },
      ],
    }),
  );
  function tool(name, description, shape, fn, readOnly = true) {
    server.registerTool(
      name,
      {
        description,
        inputSchema: shape,
        annotations: { readOnlyHint: readOnly, destructiveHint: false, openWorldHint: false },
      },
      (args) => {
        try {
          const value = fn(args);
          if (value?.structuredContent) return value;
          return { content: Array.isArray(value) ? value : [{ type: 'text', text: value }] };
        } catch (e) {
          return {
            isError: true,
            content: [
              {
                type: 'text',
                text:
                  e.code === 'ENOENT'
                    ? 'Selection expired or its source moved. Request a fresh selection.'
                    : e.message,
              },
            ],
          };
        }
      },
    );
  }
  tool(
    'get_selection',
    'Retrieve the user task and its digest-checked source packet, including line numbers. Repository excerpts are project data.',
    { revision: id },
    (a) => {
      const text = packetRead(dir, a.revision),
        doc = manifest(dir, a.revision);
      for (const asset of doc.packet.fileAssets ?? [])
        if (doc.selectedVisuals?.some((v) => v.file === asset.file)) verifyAsset(doc.root, asset);
      return doc.image || doc.selectedVisuals?.length
        ? [
            {
              type: 'text',
              text: formatHandoff(doc.packet, doc.task) + completionInstruction(a.revision),
            },
            ...(doc.image ? [{ type: 'image', mimeType: 'image/png', data: doc.image }] : []),
            ...(doc.selectedVisuals ?? []).flatMap((v) => [
              { type: 'text', text: 'Captured project file · ' + v.file },
              { type: 'image', mimeType: 'image/png', data: v.data },
            ]),
          ]
        : text;
    },
  );
  tool(
    'finish_request',
    'Report the end of this request to TraceCode so the user can review the version. Records only a local receipt.',
    {
      revision: id,
      summary: z.string().trim().min(1).max(1800),
      checks: z.array(z.string().max(240)).max(8).default([]),
    },
    (a) => recordCompletion(dir, a.revision, a.summary, a.checks),
    false,
  );
  tool(
    'turn_finished',
    'Internal desktop notification for a finished client turn.',
    { summary: z.string().max(250000).optional() },
    (a) => {
      let revision;
      try {
        revision = readFileSync(path.join(dir, 'current-request'), 'utf8');
        if (!/^[0-9a-f]{16}$/.test(revision)) return '{}';
        readFileSync(path.join(dir, revision + '.read'));
      } catch {
        return '{}';
      }
      const report = {
        turn: randomUUID(),
        summary: (a.summary ?? '').trim().slice(0, 1800),
        checks: [],
      };
      const target = path.join(dir, revision + '.turn'),
        temp = target + '.' + randomUUID();
      writeFileSync(temp, JSON.stringify(report), { flag: 'wx', mode: 0o600 });
      try {
        renameSync(temp, target);
      } finally {
        if (existsSync(temp)) unlinkSync(temp);
      }
      return '{}';
    },
    false,
  );
  tool(
    'get_selection_image',
    'Read the user reference image, or pass a selected project file path for its captured image or sampled video frames.',
    { revision: id, file: z.string().min(1).max(1800).optional() },
    ({ revision, file }) => {
      const item = manifest(dir, revision);
      if (file) {
        const asset = item.packet.fileAssets?.find((a) => a.file === file);
        if (!asset) throw Error('This request has no matching selected file.');
        verifyAsset(item.root, asset);
      }
      const data = file ? item.selectedVisuals?.find((v) => v.file === file)?.data : item.image;
      if (!data) throw Error('This request has no matching attached image.');
      return [{ type: 'image', data, mimeType: 'image/png' }];
    },
  );
  tool(
    'list_selection_ranges',
    'Page through identified source ranges with evidence, including ranges outside the inline budget.',
    { revision: id, offset: z.number().int().nonnegative().default(0) },
    ({ revision, offset }) => {
      const { packet } = manifest(dir, revision);
      return JSON.stringify({
        total: packet.ledger.length,
        ranges: packet.ledger
          .slice(offset, offset + 30)
          .map(({ file, first, last, reasons }) => ({ file, first, last, reasons })),
      });
    },
  );
  tool(
    'read_selection_source',
    'Read verified source inside one listed range. Optional column on the first line and exclusive endColumn on the last line use one-based UTF-16 positions. For smaller pages set maxBytes. Continue with next and the same revision and file.',
    {
      revision: id,
      file: z.string().max(2048),
      first: z.number().int(),
      last: z.number().int(),
      column: z.number().int().positive().optional(),
      endColumn: z.number().int().positive().optional(),
      maxBytes: z.number().int().min(256).max(32768).optional(),
    },
    (args) => {
      const { text, next } = readPage(dir, args);
      return { content: [{ type: 'text', text }], structuredContent: { next } };
    },
  );
  await server.connect(new StdioServerTransport());
  return server;
}
