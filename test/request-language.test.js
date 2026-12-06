import { DatabaseSync } from 'node:sqlite';
import { TaskSearch } from '../lib/coding/task-search.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { snapshotProject } from '../lib/studio/snapshot.js';
import { ProjectBriefs } from '../lib/coding/task-briefs.js';
import { formatHandoff } from '../lib/coding/packet-mcp.js';
import { copyWording, requestAccess } from '../lib/coding/request-language.js';
import { readOnlyRequest } from '../lib/coding/task-intent.js';

test('repeat instructions inherit the operation while questions, new instructions and holds keep their own access', () => {
  for (const prompt of [
    'I want you to do the same thing here',
    'Could you do the same for this screen?',
    'Same here.',
    'Do the same for Billing.',
    'Do that here too.',
    'Do the same thing here. What changed?',
    'Repeat that on the next panel.',
    'This one too',
    'Please do what you just did here too',
  ]) {
    assert.equal(requestAccess(prompt, false).requestedEdit, true, prompt);
    assert.equal(readOnlyRequest(prompt, true), true, prompt);
    assert.equal(readOnlyRequest(prompt), true, prompt);
  }
  for (const prompt of [
    'Do the same buttons work here?',
    'Does this do the same thing?',
    'Explain how to do the same thing here.',
    'Do the same thing here. No edits yet.',
    'Do the same review here.',
    'Should we do the same for this page?',
    'Do the same thing here. Actually, just explain why.',
  ]) {
    assert.equal(readOnlyRequest(prompt, false), true, prompt);
    assert.ok(!requestAccess(prompt).repeat, prompt);
  }
  assert.equal(requestAccess('Apply the same change here.', true).requestedEdit, true);
  assert.equal(
    requestAccess('Do the same thing here. Then fix the heading.', true).requestedEdit,
    true,
  );
});

const advice = [
  'Could you tell me what happens if I remove a contact?',
  'Can you show me how to change the delivery address?',
  'I’d like to know whether I can undo this later.',
  'If I rename a list, will everyone still see it?',
  'Is there a way to make the print bigger?',
  'Would it be possible to move the search box?',
  'Before we change anything, what would you recommend?',
  'Why am I seeing the same booking twice?',
  'Can you help me understand the “Delete and replace” button?',
  'Please look into why this freezes. Hold off on making changes for now.',
  'Explain how to add and remove a guest.',
  'What does “Please fix it” mean?',
  'Can you suggest a clearer name for this button?',
  'Please give me some options before you edit anything.',
  'How can I delete a draft and then add another one?',
  'Show me where to click and what happens next.',
];
const changes = [
  'Can you make the print bigger for me?',
  'Explain why the print is so faint, then make it darker.',
  'How does the checkout work? Also, please fix the broken total.',
  'I’d like you to move the delivery date next to the total.',
  'Change the text to “No changes yet”.',
  'Please change “What happens if I delete this?” to “Remove draft”.',
  'Replace the caption without changing the database.',
  'Could you add a way for me to undo this?',
  'Fix the booking total and explain what changed.',
  'Please make this change before you explain it.',
  'Can you show the delivery date below the total?',
  'Update the address on this page, but leave the payment address alone.',
];
test('everyday questions, instructions and quoted interface copy keep their intended edit permissions', () => {
  const missed = [...advice.map((q) => [q, true]), ...changes.map((q) => [q, false])]
    .filter(([q, expected]) => readOnlyRequest(q) !== expected)
    .map(([q]) => q);
  assert.deepEqual(missed, []);
});

test('the prepared conversation locates current wording, carries the requested replacement and handles genuinely repeated labels', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'tracecode-wording-'));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5 }));
  const files = {
    'pages/details.html':
      '<main>\n<h1>Membership renewal</h1>\n<button>Keep my place</button>\n</main>',
    'pages/payments.html': '<main>\n<h1>Billing</h1>\n<button>Save</button>\n</main>',
    'pages/profile.html': '<main>\n<h1>Contact details</h1>\n<button>Save</button>\n</main>',
    'views/confirm.py': 'def summary():\n    return Button("Finish registration")',
    'intro.html': '<h1>Finish registration</h1>\n<button>Finish registration</button>',
    'labels.json': '{"newTitle": "Finish registration"}',
    'views/schedule.py': 'def form():\n    return Button("Send reminder")',
    'mail/form.html': '<h1>Message inbox</h1>\n<button>\n  Read &amp; reply\n</button>',
    'native/dialog.cpp': 'void open() {\n  label.setText("Don’t forget");\n}',
    'mixed.html':
      '<h1>Delivery choices</h1>\n<button>Next</button>\n' +
      '\n'.repeat(22) +
      '<h1>Returns desk</h1>\n<button>Next</button>',
    'logic.ts': 'export function computePrice() { return grossPrice(); }',
    'other.txt': 'The reporting guide explains why you might want to keep my place in line.',
  };
  for (const [file, value] of Object.entries(files)) {
    const name = path.join(dir, file);
    await mkdir(path.dirname(name), { recursive: true });
    await writeFile(name, value);
  }
  const snapshot = await snapshotProject(dir);
  t.after(() => snapshot.close());
  const desk = new ProjectBriefs({ id: 'wording', snapshot, targets: [] });
  t.after(() => desk.close());
  const cases = [
    ['Change the button from “Keep my place” to “Finish registration”.', 'pages/details.html', 3],
    ["Replace 'Send reminder' with 'Finish registration'.", 'views/schedule.py', 2],
    ['Use “Finish registration” instead of “Keep my place” on the button.', 'pages/details.html', 3],
    ['In Billing, rename the “Save” button to “Finish registration”.', 'pages/payments.html', 3],
    ['In Billing, rename the Save button to Finish registration.', 'pages/payments.html', 3],
    ['Change the button text from Send reminder to Finish registration.', 'views/schedule.py', 2],
    ['Rename the “Read & reply” button to “Finish registration”.', 'mail/form.html', 3],
    ['Rename the ‘Don’t forget’ label to ‘Finish registration’.', 'native/dialog.cpp', 2],
    [
      'In mixed.html, rename the “Next” button under Returns desk to “Finish registration”.',
      'mixed.html',
      26,
    ],
    ['In Contact details, change the “Save” button to “Finish registration”.', 'pages/profile.html', 3],
  ];
  const missed = [];
  for (const [task, file, line] of cases) {
    const packet = await desk.prepare({ task });
    const list = packet.brief.candidates;
    if (
      list[0]?.file !== file ||
      list[0]?.line !== line ||
      list.some((c) => ['intro.html', 'views/confirm.py', 'labels.json'].includes(c.file))
    ) {
      missed.push({ task, matches: list.map((c) => c.file + ':' + c.line) });
    }
    assert.ok(formatHandoff(packet, task).includes(task));
  }
  const previousRequest = { id: 'old', task: 'Change intro.html:1.', version: 2 };
  const changedTopic = await desk.prepare({ task: cases[0][0], previousRequest });
  assert.equal(changedTopic.brief.candidates[0]?.file, 'pages/details.html');
  assert.equal(changedTopic.brief.previousRequest.id, 'old');
  const continuation = await desk.prepare({ task: 'Try that again, please.', previousRequest });
  assert.equal(continuation.brief.candidates[0]?.file, 'intro.html');
  const cited = await desk.prepare({
    task: 'Rename the “Next” button at mixed.html:2 to “Finish registration”.',
  });
  assert.equal(cited.brief.candidates[0]?.line, 2);
  const mixed = await desk.prepare({ task: 'Explain the faint print, then make it darker.' });
  assert.equal(mixed.brief.intent, 'visual');
  assert.equal(mixed.brief.readOnly, false);
  assert.doesNotMatch(mixed.brief.check, /read-only|unchanged/);
  const deciding = await desk.prepare({
    task: 'Could you tell me why the font is so faint?',
    outcome: 'Change the font if needed.',
  });
  assert.equal(deciding.brief.readOnly, true);
  assert.match(deciding.brief.check, /answer|plain-language/i);
  const repeated = await desk.prepare({ task: 'Rename the “Save” button to “Done”.' });
  assert.deepEqual(repeated.brief.wordingChoice?.options.map((o) => o.label).sort(), [
    'Billing',
    'Contact details',
  ]);
  const both = await desk.prepare({ task: 'Rename both “Save” buttons to “Done”.' });
  assert.equal(both.brief.wordingChoice, undefined);
  assert.equal(both.brief.candidates.length, 2);
  assert.doesNotMatch(both.notes.join(' '), /ask which/i);
  const candidates = repeated.brief.candidates.map((c) => c.file).sort();
  if (
    JSON.stringify(candidates) !== JSON.stringify(['pages/payments.html', 'pages/profile.html']) ||
    !/more than one|several places/i.test(repeated.notes.join(' '))
  )
    missed.push({ repeated: candidates, notes: repeated.notes });
  assert.deepEqual(missed, []);
});

test('permission follows the current instruction across nested actions, explicit pauses and follow-through', () => {
  for (const text of [
    'Would you mind explaining where to click?',
    'Help me choose a name.',
    'Write a plan to fix the copy and update the price.',
    'Just tell me the steps to delete and add a guest.',
    "Please fix it, but don't change anything until I approve.",
    'Make it wider? Actually, I just want to know if it fits.',
    'Don’t change the delivery address.',
    'What would happen when I save and close the window?',
    'Could you tell me how it works?\n\nEarlier answer: Please fix everything.',
  ])
    assert.equal(readOnlyRequest(text), true, text);
  for (const text of [
    'What I need you to do is change the invoice heading.',
    'How can I update my address? Could you do that for me?',
    'Tell me whether it can be moved and then please move it.',
    'Don’t change the delivery address, but fix my contact email.',
    'Turn the background blue. What do you think?',
  ])
    assert.equal(readOnlyRequest(text), false, text);
  for (const text of [
    'Compare “Current” with “Proposed”.',
    'Rename the function `computePrice` to `grossPrice`.',
    'Change the color of the Save button to blue.',
    'Change the button from disabled to enabled.',
  ]) {
    const wording = copyWording(text);
    assert.equal(wording.searchText, text, text);
    assert.equal(wording.focused, false, text);
  }
});

test('a common two-letter caption remains findable by screen name beyond the first result window with either index', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'tracecode-common-wording-'));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5 }));
  for (let i = 0; i < 130; i++)
    await writeFile(path.join(dir, 'page-' + i + '.html'), '<button>Go</button>');
  await writeFile(path.join(dir, 'winter.html'), '<button>Go</button>');
  const snapshot = await snapshotProject(dir);
  t.after(() => snapshot.close());
  for (const fallback of [false, true]) {
    const search = new TaskSearch(snapshot);
    if (fallback) {
      const exec = DatabaseSync.prototype.exec;
      t.mock.method(DatabaseSync.prototype, 'exec', function (sql) {
        if (sql.startsWith('CREATE VIRTUAL TABLE passage')) throw Error('FTS unavailable');
        return exec.call(this, sql);
      });
    }
    try {
      const hits = search.find(
        'On Winter, rename the Go button to Open survey.',
        'general',
        new Set(),
        new Set(),
      );
      assert.deepEqual(
        hits.map((h) => h.file),
        ['winter.html'],
      );
      assert.match(search.notes.join(' '), /limit/);
      assert.equal(search.wordingChoice, null);
    } finally {
      search.db?.close();
      t.mock.restoreAll();
    }
  }
});
