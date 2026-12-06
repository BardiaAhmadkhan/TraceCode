import { createHash } from 'node:crypto';
import { mkdtemp, writeFile, readFile, mkdir, rm, realpath } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { field, tid, sid, pack, span } from './fixtures.js';

const checkout = fileURLToPath(new URL('../', import.meta.url));
const digest = (s) => createHash('sha256').update(s).digest('hex');
const location = (file, text, line, column) => [
  field('code.file.path', file),
  field('code.line.number', line),
  field('tracecode.source.sha256', digest(text)),
  ...(column ? [field('code.column.number', column)] : []),
];
const entry = (n, id, label, extra = []) =>
  span(id, {
    traceId: tid(n),
    name: 'Activate control',
    attributes: [field('tracecode.layer', 'ui'), field('tracecode.ui.action', label), ...extra],
  });
const operation = (n, id, parent, name, attrs) =>
  span(id, { traceId: tid(n), parentSpanId: sid(parent), name, attributes: attrs });
const ref = (text, line) => ({ hash: digest(text), first: line, last: line });
function queryTiming(call) {
  call();
  const times = [];
  for (let i = 0; i < 24; i++) {
    const start = performance.now();
    call();
    times.push(performance.now() - start);
  }
  times.sort((a, b) => a - b);
  return {
    queries: times.length,
    medianMs: Number(((times[11] + times[12]) / 2).toFixed(2)),
    p95Ms: Number(times[22].toFixed(2)),
  };
}
export async function assessReasoning(engine = checkout, timing = false) {
  const load = (file) => import(pathToFileURL(path.join(engine, file)).href);
  const [{ Store }, { sourceEvidence }, { CodingDesk }, { snapshotProject }, { formatHandoff }] =
    await Promise.all([
      load('lib/store.js'),
      load('lib/reasoning/source-evidence.js'),
      load('lib/coding/controller.js'),
      load('lib/studio/snapshot.js'),
      load('lib/coding/packet-mcp.js'),
    ]);
  const temp = await mkdtemp(path.join(os.tmpdir(), 'tracecode-reasoning-case-')),
    root = path.join(temp, 'Reservations'),
    state = path.join(temp, 'state');
  let store, snapshot, desk;
  try {
    await mkdir(root);
    await mkdir(state);
    const save = (name, s) => writeFile(path.join(root, name), s);
    const shared = 'export const reading = 12; export const exception = 15;\n',
      terms = 'export const nightlyRate = 120;\n',
      raised = terms.replace('120', '125'),
      stock = 'SELECT current_stock FROM rooms;\n',
      page = '<button id="booking">Confirm</button><button id="other">Confirm</button>\n',
      gateway = 'export const route = "/reservation";\n',
      moved = gateway.replace('reservation', 'bookings'),
      catalog = Array.from({ length: 9000 }, (_, i) => '// Seat ' + (i + 1)).join('\n');
    for (const [f, s] of Object.entries({
      'columns.js': shared,
      'rate.js': terms,
      'stock.sql': stock,
      'index.html': page,
      'gateway.js': gateway,
      'seats.js': catalog,
    }))
      await save(f, s);
    store = new Store({ root, db: path.join(temp, 'archive.sqlite') });
    const put = (...spans) => store.ingest(pack(spans));
    put(
      entry(1, 1, 'Ordinary reading'),
      entry(1, 500, 'Exceptional reading'),
      ...Array.from({ length: 140 }, (_, i) =>
        operation(1, i + 2, 1, 'Ordinary value', location('columns.js', shared, 1, 2)),
      ),
      operation(1, 501, 500, 'Exceptional value', location('columns.js', shared, 1, 46)),
    );
    const precise = sourceEvidence(store, [
      { file: 'columns.js', current: { ...ref(shared, 1), columns: [[46, 47]] } },
    ]);
    const rateChanged = { file: 'rate.js', before: ref(terms, 1), after: ref(raised, 1) },
      stockSite = { file: 'stock.sql', current: ref(stock, 1) };
    for (let i = 0; i < 60; i++)
      put(
        entry(100 + i, 1, 'Original quote'),
        operation(100 + i, 2, 1, 'Quote', location('rate.js', terms, 1)),
      );
    put(
      entry(500, 1, 'Inspect stock'),
      operation(500, 2, 1, 'Read stock', location('stock.sql', stock, 1)),
    );
    await save('rate.js', raised);
    put(entry(900, 1, 'Revised quote'), operation(900, 2, 1, 'Quote', location('rate.js', raised, 1)));
    const pressure = sourceEvidence(store, [rateChanged, stockSite]);
    const rack = 'export const stockRoom = 2;\n',
      slot = 'SELECT slot FROM arrivals;\n';
    await save('rack.js', rack);
    await save('slots.sql', slot);
    for (let i = 0; i < 54; i++)
      put(
        entry(2000 + i, 1, 'Inspect rack'),
        operation(2000 + i, 2, 1, 'Read rack', location('rack.js', rack, 1)),
        entry(2100 + i, 1, 'Inspect slots'),
        operation(2100 + i, 2, 1, 'Read slots', location('slots.sql', slot, 1)),
      );
    put(
      entry(2700, 1, 'Book available slot'),
      operation(2700, 2, 1, 'Read rack', location('rack.js', rack, 1)),
      operation(2700, 3, 1, 'Read slots', location('slots.sql', slot, 1)),
    );
    const joint = sourceEvidence(store, [
      { file: 'rack.js', current: ref(rack, 1) },
      { file: 'slots.sql', current: ref(slot, 1) },
    ]);
    const response = (n, text, col, status) =>
      put(
        entry(n, 1, 'Confirm', location('index.html', page, 1, col)),
        operation(n, 2, 1, 'Reserve room', [
          ...location('gateway.js', text, 1, 8),
          field('tracecode.layer', 'http'),
          field('http.response.status_code', status),
        ]),
      );
    response(301, gateway, 1, 200);
    await save('gateway.js', moved);
    response(302, moved, 1, 503);
    response(303, moved, page.lastIndexOf('<button') + 1, 418);
    const gateSite = { file: 'gateway.js', before: ref(gateway, 1), after: ref(moved, 1) };
    const contrast = sourceEvidence(store, [gateSite]);
    const asked = contrast.checks.map((c) =>
      contrast.actions.find((a) => a.traceId === c.traceId && a.rootSpanId === c.rootSpanId),
    );
    for (let i = 0; i < 80; i++)
      put(
        entry(1000 + i, 1, 'Open seating'),
        operation(1000 + i, 2, 1, 'Open seats', location('seats.js', catalog, 2)),
      );
    put(
      entry(1300, 1, 'Archive seats'),
      operation(1300, 2, 1, 'Archive seats', location('seats.js', catalog, 8999)),
    );
    snapshot = await snapshotProject(root);
    const p = { id: 'assessment', snapshot, targets: [], archive: { store } };
    desk = new CodingDesk({ require: () => p, origin: 'http://127.0.0.1:1' }, () => {}, state);
    const selected = { kind: 'file', file: 'seats.js', captureHash: digest(catalog) };
    const packet = await desk.call('prepareTask', {
      project: p.id,
      client: 'codex',
      task: 'Which recorded actions use this file?',
      selection: selected,
    });
    const lines = formatHandoff(packet, 'Which recorded actions use this file?');
    const items = packet.brief.reasoning?.actions ?? [];
    await save('seats.js', catalog + '\n// current working revision');
    const edited = await desk.call('prepareTask', {
      project: p.id,
      task: 'Which recorded actions use this file?',
      selection: selected,
    });
    return {
      staleActions: edited.brief.reasoning?.actions.length ?? null,
      staleChecked:
        edited.brief.reasoning?.sites?.[0]?.current?.hash ===
        digest(catalog + '\n// current working revision'),
      version: JSON.parse(await readFile(path.join(engine, 'package.json'), 'utf8')).version,
      ...(timing && {
        warmQueries: {
          exactColumn: queryTiming(() =>
            sourceEvidence(store, [
              { file: 'columns.js', current: { ...ref(shared, 1), columns: [[46, 47]] } },
            ]),
          ),
          jointPlan: queryTiming(() =>
            sourceEvidence(store, [
              { file: 'rack.js', current: ref(rack, 1) },
              { file: 'slots.sql', current: ref(slot, 1) },
            ]),
          ),
        },
      }),
      jointChecks: joint.checks.map((c) => c.label),
      jointCoverage: joint.coverage.covered,
      sampledJointActions: joint.coverage.sampledActions ?? joint.actions.length,
      qualifiedColumn: precise.checks.map((c) => c.label),
      crowdedTargets: pressure.coverage.covered,
      reviewedQuote: pressure.checks.some((c) => c.label === 'Revised quote'),
      reviewedCheck: asked.length > 0 && asked.every((a) => a.paths.some((p) => p.side === 'after')),
      currentFileActions: [...new Set(items.map((a) => a.label))].sort(),
      handoffIncludesRare: typeof lines === 'string' && lines.includes('Archive seats'),
      comparisons: (contrast.comparisons ?? []).map((c) => ({
        before: c.before.value,
        after: c.after.value,
      })),
      scope: packet.brief.reasoning?.sites?.[0]?.scope ?? null,
    };
  } finally {
    await desk?.close();
    store?.close();
    await snapshot?.close();
    if (
      path.dirname(await realpath(temp)) === (await realpath(os.tmpdir())) &&
      path.basename(temp).startsWith('tracecode-reasoning-case-')
    )
      await rm(temp, { recursive: true, force: true, maxRetries: 5 });
  }
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const prior = process.argv[2] ? await assessReasoning(path.resolve(process.argv[2]), true) : null;
  console.log(JSON.stringify({ prior, current: await assessReasoning(checkout, true) }, null, 2));
}
