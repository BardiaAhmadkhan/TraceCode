import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';
import { mkdir, mkdtemp, readFile, realpath, rm, unlink, writeFile } from 'node:fs/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
const here = fileURLToPath(new URL('../', import.meta.url));
const qualified = [
  ['C++', 'cpp', 'int invoice_cost(int gross) {', 'int ', ';', 'return due;', '}'],
  ['Java', 'java', 'class Invoice { int cost(int gross) {', 'int ', ';', 'return due;', '} }'],
  ['Go', 'go', 'package ledger\nfunc invoiceCost(gross int) int {', '', '', 'return due', '}'],
  ['Rust', 'rs', 'fn invoice_cost(gross: i32) -> i32 {', 'let ', ';', 'due', '}'],
  ['C#', 'cs', 'class Invoice { int Cost(int gross) {', 'int ', ';', 'return due;', '} }'],
  ['PHP', 'php', '<?php function invoice_cost($gross) {', '$', ';', 'return $due;', '}'],
  ['Ruby', 'rb', 'def invoice_cost(gross)', '', '', 'due', 'end'],
  ['Kotlin', 'kt', 'fun invoiceCost(gross: Int): Int {', 'val ', '', 'return due', '}'],
  ['Swift', 'swift', 'func invoiceCost(_ gross: Int) -> Int {', 'let ', '', 'return due', '}'],
];
function moduleFixture([language, ext, open, prefix, end, ret, close]) {
  const fn = ext === 'go' ? ' := ' : ' = ',
    v = (n) => (ext === 'php' ? '$' + n : n);
  const formulas = [
    ['rate', '3'],
    ['fees', v('rate') + ' * 2'],
    ['credit', v('fees') + ' - 1'],
    ['discount', v('credit') + ' + 2'],
    ['due', v('gross') + ' - ' + v('discount')],
  ];
  const rows = formulas.map(([key, expr]) => prefix + key + fn + expr + end);
  const old = open + '\n' + rows.map((r) => '  ' + r).join('\n') + '\n  ' + ret + '\n' + close;
  const current =
    open.replace(/invoice_cost|invoiceCost|cost|Cost/, 'charge') +
    '\n' +
    rows.map((r) => '      ' + r).join('\n') +
    '\n      ' +
    ret +
    '\n' +
    close;
  const line = old.split('\n').findIndex((r) => r.includes(v('credit') + fn)) + 1;
  const column = old.split('\n')[line - 1].indexOf(v('fees')) + 1;
  return {
    language,
    file: 'old/ledger.' + ext,
    to: 'new/charge.' + ext,
    old,
    current,
    line,
    column,
    wantLine: line,
    wantColumn: column + 4,
  };
}
const cases = qualified.map(moduleFixture);
const sql = [
  'WITH arrivals AS (SELECT quantity FROM visits),',
  'reserved AS (SELECT quantity FROM arrivals),',
  'allocated AS (SELECT SUM(quantity) AS total FROM reserved),',
  'current_balances AS (SELECT total FROM allocated)',
  'SELECT total FROM current_balances;',
];
cases.push({
  language: 'SQL',
  file: 'old/ledger.sql',
  to: 'new/charge.sql',
  old: sql.join('\n'),
  current: '-- use active ledger\n' + sql.map((s) => '  ' + s).join('\n'),
  line: 3,
  column: 22,
  wantLine: 4,
  wantColumn: 24,
});
cases.push({
  language: 'TypeScript',
  file: 'old/controls.ts',
  to: 'new/actions.ts',
  old: 'export function reserve(){\n  auditReservationRequest();\n  return 7;\n}',
  current:
    '// application action\nexport function reserve(){\n  auditReservationRequest();\n  return 8;\n}',
  line: 3,
  column: 6,
  wantLine: 2,
  wantColumn: 17,
});
cases.push({
  language: 'Python',
  file: 'old/gateway.py',
  to: 'new/checkout.py',
  old: 'def submit_order(customer):\n    account = load_account(customer)\n    return account.send(1)',
  current:
    'def submit_order(customer):\n    account = load_account(customer)\n    return account.send(2)',
  line: 3,
  column: 10,
  wantLine: 1,
  wantColumn: 5,
});
cases.push({
  language: 'HTML',
  file: 'old/rooms.html',
  to: 'new/bookings.html',
  old: '<form id="reservation">\n<button id="hold" data-action="hold-room">Book</button>\n</form>',
  current:
    '<h1>Bookings</h1>\n<form id="reservation">\n<button id="hold" data-action="hold-room">Reserve</button>\n</form>',
  line: 2,
  column: 1,
  wantLine: 3,
  wantColumn: 1,
});
async function assess(root) {
  const mod = (rel) => import(pathToFileURL(path.join(root, rel)).href);
  const { snapshotProject } = await mod('lib/studio/snapshot.js'),
    { WorkingSources } = await mod('lib/coding/working-sources.js'),
    { SourceContinuity } = await mod('lib/coding/source-continuity.js');
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'tracecode-refactor-assess-'));
  const write = async (f, s) => {
    const dest = path.join(tmp, f);
    await mkdir(path.dirname(dest), { recursive: true });
    await writeFile(dest, s);
  };
  let snapshot;
  try {
    for (const c of cases) await write(c.file, c.old);
    for (let i = 0; i < 400; i++)
      await write('modules/feature-' + i + '.ts', 'export const localFeature' + i + ' = ' + i + ';\n');
    const ambiguous = '<button id="save" data-action="persist-balance">Save balance</button>';
    await write('billing.html', ambiguous);
    snapshot = await snapshotProject(tmp);
    for (const c of cases) {
      await unlink(path.join(tmp, c.file));
      await write(c.to, c.current);
    }
    await write('billing.html', '<h1>Overview</h1>');
    await write('member.html', ambiguous.replace('Save balance', 'Save member balance'));
    await write('team.html', ambiguous.replace('Save balance', 'Save team balance'));
    const start = performance.now(),
      catalog = new WorkingSources(snapshot),
      current = catalog.refresh(),
      resolver = new SourceContinuity(snapshot, current);
    const results = cases.map((c) => {
      const hit = resolver.map({ file: c.file, anchor: c.line, column: c.column });
      return {
        language: c.language,
        correct:
          hit?.seed.file === c.to &&
          hit?.seed.anchor === c.wantLine &&
          hit?.seed.column === c.wantColumn,
        misassigned:
          !!hit &&
          (hit.seed.file !== c.to ||
            hit.seed.anchor !== c.wantLine ||
            hit.seed.column !== c.wantColumn),
      };
    });
    let options = [];
    const ambiguousHit = resolver.map({ file: 'billing.html', anchor: 1, column: 1 }, (o) => {
      options = o;
    });
    const elapsedMs = Math.round(performance.now() - start);
    return {
      version: JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8')).version,
      unchangedFiles: 400,
      cases: results.length,
      correct: results.filter((r) => r.correct).length,
      misassigned: results.filter((r) => r.misassigned).length,
      ambiguousWithheld: !ambiguousHit,
      explicitAlternatives: options.length,
      elapsedMs,
      recovered: results.filter((r) => r.correct).map((r) => r.language),
      missing: results.filter((r) => !r.correct).map((r) => r.language),
    };
  } finally {
    await snapshot?.close();
    if (
      path.dirname(await realpath(tmp)) === (await realpath(os.tmpdir())) &&
      path.basename(tmp).startsWith('tracecode-refactor-assess-')
    )
      await rm(tmp, { recursive: true, force: true, maxRetries: 4 });
  }
}
const before = process.argv[2] ? await assess(path.resolve(process.argv[2])) : undefined,
  after = await assess(here);
console.log(JSON.stringify({ before, after }, null, 2));
assert.equal(after.correct, cases.length);
assert.equal(after.misassigned, 0);
assert.ok(after.ambiguousWithheld);
assert.equal(after.explicitAlternatives, 2);
