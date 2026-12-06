import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { mkdir, mkdtemp, readFile, realpath, rename, rm, unlink, writeFile } from 'node:fs/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = fileURLToPath(new URL('../', import.meta.url));
const renames = [
  {
    language: 'JavaScript',
    ext: 'js',
    before:
      'export function alignCourse(track){\n  verifyRouteDepth(track);\n  const point = sampleOceanRoute(track);\n  return point + 1;\n}',
    after:
      '// Survey actions\nexport function establishBearing(track){\n  verifyRouteDepth(track);\n  const point = sampleOceanRoute(track);\n  return point + 9;\n}',
    line: 3,
    column: 15,
    want: [4, 15],
  },
  {
    language: 'TypeScript',
    ext: 'ts',
    before:
      'export function quoteInvoice(bill: Bill){\n  normalizeInvoiceItems(bill);\n  const total = roundInvoiceTotal(bill);\n  return total + 3;\n}',
    after:
      '// Revised billing\nexport function issueEstimate(bill: Bill){\n  normalizeInvoiceItems(bill);\n  const total = roundInvoiceTotal(bill);\n  return total + 8;\n}',
    line: 4,
    column: 13,
    want: [2, 17],
  },
  {
    language: 'Python',
    ext: 'py',
    before:
      'def book(customer):\n    validate_guest_profile(customer)\n    room = assign_vacant_room(customer)\n    return room + 1',
    after:
      '# Arrival desk\ndef register_arrival(customer):\n    validate_guest_profile(customer)\n    room = assign_vacant_room(customer)\n    return room + 6',
    line: 3,
    column: 14,
    want: [4, 14],
  },
  {
    language: 'CSS',
    ext: 'css',
    before: '@media print {\n.ticket { border-radius: 13px; letter-spacing: .17em; color: green; }\n}',
    after:
      '/* Paper tickets */\n@media print {\n.receipt { border-radius: 13px; letter-spacing: .17em; color: blue; }\n}',
    line: 2,
    column: 8,
    want: [3, 1],
  },
  {
    language: 'HTML',
    ext: 'html',
    before:
      '<form id="freight">\n<button id="route" data-action="assign-berth" aria-controls="dock-summary">Route</button>\n</form>',
    after:
      '<h1>Harbour desk</h1>\n<form id="freight">\n<button id="berth" data-action="assign-berth" aria-controls="dock-summary">Confirm berth</button>\n</form>',
    line: 2,
    column: 1,
    want: [3, 1],
  },
];
const cycles = [
  [
    'C++',
    'cpp',
    'int booking_cost(int units) {',
    '  int unit_cost = units * 7;',
    '  return unit_cost + 5;',
    '}',
  ],
  [
    'Rust',
    'rs',
    'fn route_cost(units: i32) -> i32 {',
    '  let unit_cost = units * 7;',
    '  unit_cost + 5',
    '}',
  ],
  [
    'Go',
    'go',
    'package bookings\nfunc quote(units int) int {',
    '  unitCost := units * 7',
    '  return unitCost + 5',
    '}',
  ],
  [
    'Java',
    'java',
    'class Booking { int quote(int units) {',
    '  int unitCost = units * 7;',
    '  return unitCost + 5;',
    '} }',
  ],
  [
    'SQL',
    'sql',
    'WITH opening AS (SELECT cost FROM reservations),',
    '  collected AS (SELECT SUM(cost) AS total FROM opening)',
    'SELECT total + 5 FROM collected;',
    '',
  ],
  [
    'PHP',
    'php',
    '<?php function quoteRoom($units) {',
    '  $unitCost = $units * 7;',
    '  return $unitCost + 5;',
    '}',
  ],
].map(([language, ext, header, calc, selected, end]) => ({
  language,
  ext,
  before: [header, calc, selected, end].join('\n'),
  line: header.split('\n').length + 2,
  column: selected.indexOf('+') + 1,
}));
const safety = [
  [
    'two interchangeable replacements',
    'old/ambiguous.py',
    'def old_card(order):\n    validate_card_total(order)\n    document_card_fees(order)\n    return 4',
  ],
  [
    'removed control',
    'old/deleted.html',
    '<button id="unlink" data-action="unlink-photo">Remove photo</button>',
  ],
];
const file = (c) => 'old/feature.' + c.ext,
  destination = (c) => 'current/feature.' + c.ext;
async function measure(root) {
  const mod = (f) => import(pathToFileURL(path.join(root, f)).href);
  const { snapshotProject } = await mod('lib/studio/snapshot.js'),
    { ProjectBriefs } = await mod('lib/coding/task-briefs.js');
  const folder = await mkdtemp(path.join(os.tmpdir(), 'tracecode-selection-history-'));
  const write = async (f, text) => {
    await mkdir(path.dirname(path.join(folder, f)), { recursive: true });
    await writeFile(path.join(folder, f), text);
  };
  const remove = (f) => unlink(path.join(folder, f));
  let capture, desk;
  const rows = [];
  try {
    for (const c of [...renames, ...cycles]) await write(file(c), c.before);
    for (const [, f, b] of safety) await write(f, b);
    for (let i = 0; i < 400; i++)
      await write('catalog/record-' + i + '.ts', 'export const record' + i + ' = ' + i + ';');
    capture = await snapshotProject(folder);
    desk = new ProjectBriefs({ id: 'assessment', snapshot: capture, targets: [] });
    const ask = (f, line, column) =>
      desk.prepare({
        selection: { kind: 'source', file: f, line, column },
        task: 'Explain this selected item.',
        scope: 'direct',
      });
    function position(q, original) {
      if (!q.ledger.length) return null;
      const point = q.continuity?.items?.[0]?.current;
      const entry = q.ledger.find(
        (r) =>
          r.file === (point?.file ?? original[0]) && r.anchors.includes(point?.line ?? original[1]),
      );
      return entry
        ? [entry.file, point?.line ?? original[1], point?.column ?? original[2]]
        : ['unexpected selection'];
    }
    for (const c of cycles) {
      await mkdir(path.join(folder, 'current'), { recursive: true });
      await rename(path.join(folder, file(c)), path.join(folder, destination(c)));
      const original = [file(c), c.line, c.column];
      const first = await ask(...original);
      assert.deepEqual(
        position(first, original),
        [destination(c), c.line, c.column],
        'setup ' + c.language,
      );
    }
    for (const c of cycles) {
      await write(file(c), c.before);
      await write(destination(c), '\n' + c.before);
    }
    for (const c of renames) {
      await remove(file(c));
      await write(destination(c), c.after);
    }
    for (const [, f] of safety) await remove(f);
    for (const side of ['public', 'staff'])
      await write(
        side + '/card.py',
        safety[0][2].replace('old_card', side + '_card').replace('return 4', 'return 9'),
      );
    for (const c of [...cycles, ...renames]) {
      const original = [file(c), c.line, c.column],
        wanted = [destination(c), ...(c.want ?? [c.line + 1, c.column])];
      const actual = position(await ask(...original), original);
      rows.push({
        scenario: c.language + (c.want ? ' · renamed implementation' : ' · restored old path'),
        wanted,
        actual,
      });
    }
    for (const [name, f] of safety) {
      const original = [f, 1, 1];
      rows.push({ scenario: name, wanted: null, actual: position(await ask(...original), original) });
    }
    const fixed = rows.filter((r) => r.wanted),
      adverse = rows.filter((r) => !r.wanted);
    return {
      version: JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8')).version,
      backgroundFiles: 400,
      checks: rows.length,
      correctPositions: fixed.filter((r) => JSON.stringify(r.actual) === JSON.stringify(r.wanted))
        .length,
      wrongPositions: fixed.filter(
        (r) => r.actual && JSON.stringify(r.actual) !== JSON.stringify(r.wanted),
      ).length,
      unresolvedPositions: fixed.filter((r) => !r.actual).length,
      correctAbstentions: adverse.filter((r) => !r.actual).length,
      rows,
    };
  } finally {
    await desk?.close();
    await capture?.close();
    if (
      path.dirname(await realpath(folder)) === (await realpath(os.tmpdir())) &&
      path.basename(folder).startsWith('tracecode-selection-history-')
    )
      await rm(folder, { recursive: true, force: true, maxRetries: 4 });
  }
}
const baseline = process.argv[2] ? await measure(path.resolve(process.argv[2])) : null;
const current = await measure(here);
console.log(JSON.stringify({ baseline, current }, null, 2));
assert.equal(current.correctPositions, renames.length + cycles.length);
assert.equal(current.correctAbstentions, safety.length);
