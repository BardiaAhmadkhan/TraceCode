import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';
import { focusedAnswerEvidence } from '../lib/coding/symbol-evidence.js';
import { requestAccess, factualSearchText } from '../lib/coding/request-language.js';
import { ProjectBriefs, packetNavigator } from '../lib/coding/task-briefs.js';
import { formatHandoff } from '../lib/coding/packet-mcp.js';
import { ChatWorkspace } from '../lib/coding/chat-workspace.js';
import { snapshotProject } from '../lib/studio/snapshot.js';
test('distinguishes response values, desired interface states and durable deliverables', () => {
  const facts = [
    'A shipment weighs 3 kg. Report the current cost and provider. Answer with a table.',
    'Follow the lookup logic and give its public URL.',
    'For this example, give the three exact output strings. Finish with a JSON object.',
    'Report the label on the first screen in your answer.',
    'Classify the values in my reply. Use JSON arrays for lists.',
    'Explain which boxes are read-only.',
    'Give the destination of a static asset and the public URL of an image.',
    'Keep the repository read-only. Report the results.',
  ];
  for (const q of facts) assert.equal(requestAccess(q).readOnly, true, q);
  for (const q of [
    'Show every checkbox as read-only.',
    'When I open the form, it looks editable. Keep the fields disabled.',
    'Show the current price on the dashboard.',
    'Create a JSON file with the totals, then report its location.',
    'Explain the issue and fix it.',
    'Give the button a new color.',
    'Keep the rest unchanged and change the title.',
    'Make the API return a JSON array.',
    'Write reports/latest.json with this information.',
    'List the names and save the results to names.json.',
    'Give the output a title.',
    'Report the totals to metrics/report.json.',
  ])
    assert.equal(requestAccess(q).readOnly, false, q);
  assert.equal(
    requestAccess('Do not edit anything. Explain how to make the form read-only.').readOnly,
    true,
  );
  assert.equal(requestAccess('Run the tests and report the results.').requestsRun, true);
  assert.equal(requestAccess('Explain how to run the tests.').requestsRun, undefined);
  assert.equal(
    factualSearchText('Report the fee. Finish with one JSON object. Use JSON arrays for lists.'),
    'Report the fee.',
  );
  assert.equal(
    factualSearchText('Change the API to return JSON arrays.'),
    'Change the API to return JSON arrays.',
  );
});
test('a factual packet keeps separate named definitions in one file and omits a long docstring', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'tc-factual-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const body = [
    'def tally_units(value):',
    '    """',
    '    Detailed help for customers.'.repeat(1),
    ...Array(30).fill('    Additional supporting documentation.'),
    '    """',
    '    return value * 2',
    '',
    'def label_units(value):',
    '    return "units" if value != 1 else "unit"',
    '',
  ].join('\n');
  await fs.writeFile(path.join(root, 'measure.py'), body);
  const snapshot = await snapshotProject(root);
  t.after(() => snapshot.close());
  const p = { id: 'facts', snapshot },
    briefs = new ProjectBriefs(p);
  t.after(() => briefs.close());
  const task =
    'Report the results of tally_units and label_units for three items. Finish with one JSON object.';
  const packet = await briefs.prepare({ task });
  assert.equal(packet.brief.readOnly, true);
  assert(packet.content.includes('return value * 2'));
  assert(packet.content.includes('return "units"'));
  const offered = formatHandoff(packet, task, 'chat', { answerOnly: true });
  assert(offered.includes('return value * 2'));
  assert(offered.includes('return "units"'));
  assert((offered.match(/Additional supporting documentation/g) ?? []).length < 3);
  const ws = new ChatWorkspace({ project: p, navigate: packetNavigator(packet), readOnly: true });
  t.after(() => ws.close());
  const reply = await ws.handle('project_context', { query: 'tally_units and label_units' });
  assert(reply.sources.some((s) => s.text?.includes('return value * 2')));
  assert(reply.sources.some((s) => s.text?.includes('return "units"')));
});
test('a requested isolated run cannot grant an edit or bypass command review', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'tc-fact-run-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await fs.writeFile(path.join(root, 'task.js'), 'console.log("ok");');
  const snapshot = await snapshotProject(root);
  t.after(() => snapshot.close());
  const effect = [],
    gate = {
      offer(e) {
        effect.push(e);
        return { proposal: 'bound' };
      },
      review: async () => false,
      withdraw() {},
      settle() {},
    };
  const locked = new ChatWorkspace({ project: { snapshot }, gate, readOnly: true });
  t.after(() => locked.close());
  const request = { argv: ['npm', 'test'] };
  await assert.rejects(locked.handle('run_command', request), /allows reading/);
  const observed = new ChatWorkspace({
    project: { snapshot },
    readOnly: true,
    allowIsolatedRun: true,
    gate,
  });
  t.after(() => observed.close());
  await assert.rejects(
    observed.handle('write_file', { file: 'untouched.js', expectedHash: 'new', text: 'new' }),
    /allows reading/,
  );
  const r = await observed.handle('run_command', request);
  assert.equal(r.proposal, 'bound');
  assert.equal(effect.length, 1);
  const d = await observed.handle('explain_action', {
    proposal: r.proposal,
    what: 'Run the test.',
    why: 'Check its result.',
    effect: 'Use the private copy.',
  });
  assert.equal(d.status, 'declined');
  await assert.rejects(fs.access(path.join(root, 'untouched.js')));
});
test('a focused answer only offers fully delivered lines from the displayed source revision', () => {
  const file = 'totals.py',
    hash = 'a'.repeat(64);
  const docs = new Map([
    [
      file,
      { hash, lines: ['def item_total(order):', '    return order.get("[private]")', 'not delivered'] },
    ],
  ]);
  const seeds = [
    { file, first: 1, last: 2, reason: 'Named declaration item_total', strongSymbol: true },
  ];
  const shown = [{ file, hash, first: 1, last: 2 }];
  const ledger = [{ file, hash, first: 1, last: 2, anchors: [1] }];
  const answer = focusedAnswerEvidence(docs, ledger, shown, seeds, 'extra context '.repeat(100));
  assert.match(answer, /\[private\]/);
  assert(!answer.includes('not delivered'));
  assert.equal(
    focusedAnswerEvidence(docs, ledger, [{ ...shown[0], last: 1 }], seeds, 'long enough '.repeat(100)),
    null,
  );
  assert.equal(
    focusedAnswerEvidence(
      docs,
      ledger,
      [{ ...shown[0], hash: 'changed' }],
      seeds,
      'long enough '.repeat(100),
    ),
    null,
  );
});
