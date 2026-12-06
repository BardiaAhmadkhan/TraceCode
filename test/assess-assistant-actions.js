import assert from 'node:assert/strict';
import { LineReads } from '../lib/coding/line-edits.js';
import { commandEffects, editEffects } from '../lib/coding/command-effects.js';
import { digest } from '../lib/coding/files.js';

const file = 'limits.ts',
  original = Array.from({ length: 900 }, (_, i) => 'export const limit' + i + ' = ' + i + ';').join(
    '\n',
  ),
  base = { text: original, hash: digest(original) },
  reader = new LineReads();
const replacement = 'export const limit460 = 461;',
  line = 461;
const request = { file, base: 'selection', edits: [{ first: line, last: line, lines: [replacement] }] };
reader.prime([{ file, hash: base.hash, first: line, last: line }], () => base);
const expected = original.replace('export const limit460 = 460;', replacement);
assert.equal(reader.plan(file, request.base, request.edits, base).text, expected);
const fullWriteBytes = Buffer.byteLength(
  JSON.stringify({ file, expectedHash: base.hash, text: expected }),
);
const rangeEditBytes = Buffer.byteLength(JSON.stringify(request));
let preserved = 0,
  conflicts = 0;
for (let i = 1; i <= 32; i++) {
  const before = Array.from({ length: i }, (_, j) => '// independent ' + j).join('\n') + '\n',
    after = '\n// separate change ' + i;
  const live = before + original + after;
  const p = reader.plan(file, request.base, request.edits, { text: live, hash: digest(live) });
  assert.equal(p.text, before + expected + after);
  assert.ok(p.rebased);
  preserved++;
  const changed = live.replace(
    'export const limit460 = 460;',
    'export const limit460 = ' + (i + 20) + ';',
  );
  assert.throws(
    () => reader.plan(file, request.base, request.edits, { text: changed, hash: digest(changed) }),
    /uniquely/,
  );
  conflicts++;
}
const files = {
  'reports/package.json': JSON.stringify({ scripts: { preview: 'sh scripts/report.sh' } }),
  'reports/scripts/report.sh': '# Preview\nprintf sample > summary.txt\n',
};
const review = commandEffects(['npm', '--prefix', 'reports', 'run', 'preview'], {
  readSource: (f) => files[f] ?? null,
});
assert.equal(review.evidence.find((e) => e.kind === 'output').source.line, 2);
const controls = [
  ['sqlite3', 'notes.db', "SELECT 'update'"],
  ['git', 'reflog', 'show'],
  ['sh', '-c', 'echo ready', 'sample; rm report.txt'],
];
assert.ok(
  controls.every((argv) => {
    const r = commandEffects(argv);
    return r.review && !r.hazards.some((k) => ['data', 'history', 'remove'].includes(k));
  }),
);
assert.equal(editEffects(file, original, 'Z'.repeat(original.length)).review, true);
console.log(
  JSON.stringify(
    {
      fixtureLines: 900,
      fullWriteArgumentBytes: fullWriteBytes,
      rangeEditArgumentBytes: rangeEditBytes,
      reductionPercent: Number((100 * (1 - rangeEditBytes / fullWriteBytes)).toFixed(2)),
      independentEditsPreserved: preserved,
      overlapConflictsHeld: conflicts,
      nestedOutputSource: review.evidence.find((e) => e.kind === 'output'),
      literalAndReadOnlyControls: controls.length,
      sameLengthRewriteHeld: true,
    },
    null,
    2,
  ),
);
