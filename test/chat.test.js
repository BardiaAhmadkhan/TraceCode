import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, writeFile, readFile, rm, link } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { shellShape } from '../lib/coding/command-shape.js';
import { commandEffects, editEffects, intrinsic } from '../lib/coding/command-effects.js';
import { ConsentBook } from '../lib/coding/consent.js';
import { ChatWorkspace, projectPath } from '../lib/coding/chat-workspace.js';
import { RequestHistory } from '../lib/coding/request-history.js';
import { SourceWitnesses, citedSource } from '../lib/coding/source-witnesses.js';
import { ChatHistory, sharedUrl } from '../lib/coding/chat-history.js';

const explanation = {
  what: 'Run the selected project check.',
  why: 'It verifies your requested change.',
  effect: 'The check can write output inside its temporary copy.',
};
const temp = async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'tracecode-chat-check-'));
  t.after(() => rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  return directory;
};

test('command review follows package lifecycles, literal quoting, output paths and uncertain program behavior', () => {
  const shape = shellShape("echo 'one;two' && echo three\\|four > 'preview result.txt'");
  assert.deepEqual(shape.pieces, [
    ['echo', 'one;two'],
    ['echo', 'three|four'],
  ]);
  assert.deepEqual(shape.redirects, ['preview result.txt']);
  assert.equal(shape.uncertain, false);
  assert.equal(shellShape('echo "$TARGET"').uncertain, true);
  const effect = commandEffects(['npm', 'run', 'check'], {
    scripts: {
      precheck: 'npm run gather',
      gather: 'echo ready > summary.txt',
      check: 'node verify.js',
      postcheck: 'echo done',
    },
  });
  assert.ok(effect.review);
  assert.match(effect.effects.join(' '), /precheck/);
  assert.match(effect.effects.join(' '), /postcheck/);
  assert.match(effect.effects.join(' '), /summary.txt/);
  assert.ok(
    commandEffects(['sqlite3', 'scratch.db', 'UPDATE preferences SET tone=1']).hazards.includes('data'),
  );
  assert.ok(commandEffects(['git', 'push', 'origin']).hazards.includes('publish'));
  assert.ok(commandEffects(['custom-check', '--info']).review);
  assert.equal(commandEffects(['pwd']).review, false);
  assert.equal(commandEffects(['pwd'], { requested: true }).review, true);
  assert.equal(intrinsic(['echo', 'a > b']), 'literal');
  assert.equal(intrinsic(['echo', '-n', 'a']), null);
  assert.equal(editEffects('README.md', 'A'.repeat(600), '', false).review, true);
  assert.equal(editEffects('notes.txt', 'one', 'two').review, false);
});

test('consent is explained, scoped, exact-once, cancellable and cannot be silently replayed', async () => {
  const c = new AbortController(),
    events = [],
    book = new ConsentBook(c.signal, (b) => events.push(b));
  const effect = editEffects('summary.txt', 'information', '');
  const first = book.offer(effect, 'remove summary'),
    second = book.offer(effect, 'remove unrelated file');
  assert.throws(() => book.offer(effect, 'remove summary'), /outstanding/);
  assert.equal(book.settle(first.proposal, true), false);
  await assert.rejects(
    book.review(first.proposal, { ...explanation, effect: 'This only reads the file.' }),
    /conflicts/,
  );
  assert.equal(events.length, 0);
  const pending = book.review(first.proposal, explanation);
  assert.equal(events[0].phase, 'waiting');
  assert.equal(book.settle(second.proposal, true), false);
  assert.equal(book.settle(first.proposal, false), true);
  assert.equal(await pending, false);
  assert.equal(book.settle(first.proposal, true), false);
  assert.throws(() => book.offer(effect, 'remove summary'), /declined/);
  const other = book.review(second.proposal, explanation);
  c.abort();
  assert.equal(await other, false);
  assert.equal(events.at(-1).phase, 'cancelled');
  const timerBook = new ConsentBook(new AbortController().signal, () => {}, { timeout: 10 });
  const id = timerBook.offer(effect, 'timer').proposal;
  const keeper = setTimeout(() => {}, 1000);
  try {
    assert.equal(await timerBook.review(id, explanation), false);
    assert.equal(timerBook.settle(id, true), false);
  } finally {
    clearTimeout(keeper);
  }
});

test('workspace binds review to the captured source and runs only the approved action once', async (t) => {
  const root = await temp(t),
    events = [],
    runs = [],
    signal = new AbortController(),
    gate = new ConsentBook(signal.signal, (e) => events.push(e));
  const project = { snapshot: { origin: root } },
    workspace = new ChatWorkspace({
      project,
      signal: signal.signal,
      gate,
      readOnly: false,
      run: async (s, args) => {
        runs.push([args, await readFile(path.join(s.root, 'package.json'), 'utf8')]);
        return { status: 'completed' };
      },
    });
  t.after(async () => {
    signal.abort();
    await workspace.close();
  });
  const declared = JSON.stringify({ scripts: { check: 'echo first' } });
  await writeFile(path.join(root, 'package.json'), declared);
  const command = { argv: ['npm', 'run', 'check'] };
  const first = await workspace.invoke('run_command', command);
  assert.equal(runs.length, 0);
  await writeFile(
    path.join(root, 'package.json'),
    JSON.stringify({ scripts: { check: 'echo changed' } }),
  );
  const approval = workspace.invoke('explain_action', { proposal: first.proposal, ...explanation });
  assert.equal(runs.length, 0);
  assert.equal(gate.settle(first.proposal, true), true);
  await approval;
  assert.deepEqual(runs, [[command.argv, declared]]);
  await assert.rejects(
    workspace.invoke('explain_action', { proposal: first.proposal, ...explanation }),
    /no longer/,
  );
  const second = await workspace.invoke('run_command', {
    argv: ['echo', 'waiting'],
    requestPermission: true,
  });
  const refusal = workspace.invoke('explain_action', { proposal: second.proposal, ...explanation });
  gate.settle(second.proposal, false);
  assert.equal((await refusal).status, 'declined');
  await assert.rejects(
    workspace.invoke('run_command', { argv: ['echo', 'waiting'], requestPermission: true }),
    /declined/,
  );
  assert.equal(runs.length, 1);
  assert.equal(workspace.copies.size, 0);
  assert.ok(events.every((e) => !Object.hasOwn(e, 'argv')));
});

test('ordinary text edits preserve concurrent work, private files and read-only responses', async (t) => {
  const root = await temp(t),
    signal = new AbortController(),
    gate = new ConsentBook(signal.signal, () => {}),
    workspace = new ChatWorkspace({
      project: { snapshot: { origin: root } },
      signal: signal.signal,
      gate,
    });
  t.after(async () => {
    signal.abort();
    await workspace.close();
  });
  const write = (file, text, expectedHash = 'new') =>
    workspace.invoke('write_file', { file, text, expectedHash });
  const result = await write('nested/hello.txt', 'first');
  await assert.rejects(write('nested/hello.txt', 'replacement'), /EEXIST/);
  await writeFile(path.join(root, 'nested', 'hello.txt'), 'external');
  await assert.rejects(write('nested/hello.txt', 'replacement', result.hash), /changed/);
  assert.equal(await readFile(path.join(root, 'nested', 'hello.txt'), 'utf8'), 'external');
  const current = await workspace.invoke('read_file', { file: 'nested/hello.txt' });
  await write('nested/hello.txt', 'valid', current.hash);
  for (const file of [
    '../elsewhere',
    '.git/config',
    '.env',
    'D:/notes',
    'CON.txt',
    'notes.txt:part',
    'folder\\other',
  ])
    assert.throws(() => projectPath(file));
  await link(path.join(root, 'nested', 'hello.txt'), path.join(root, 'alias'));
  await assert.rejects(workspace.invoke('read_file', { file: 'alias' }), /regular/);
  assert.equal((await write('package.json', '{}')).status, 'explanation_required');
  workspace.readOnly = true;
  await assert.rejects(write('other.txt', 'x'), /reading and answering/);
  await assert.rejects(workspace.invoke('run_command', { argv: ['pwd'] }), /reading and answering/);
});

test('repeat basis uses only completed turns in the same project, assistant and privacy scope', async (t) => {
  const root = await temp(t),
    p = { snapshot: { origin: root } },
    other = { snapshot: { origin: path.join(root, 'other') } };
  const repo = new RequestHistory(),
    history = new ChatHistory(repo);
  t.after(() => repo.close());
  const save = (task, readOnly, extra = {}) => {
    const row = {
      id: randomUUID(),
      provider: 'codex',
      task,
      readOnly,
      phase: 'working',
      blocks: [],
      ...extra,
    };
    history.begin(p, row);
    row.phase = extra.phase ?? 'complete';
    history.save(p, row);
    return row;
  };
  const edit = save('Group the selected cards.', false, { version: { count: 3 } });
  const repeat = 'I want you to do the same thing here';
  save(repeat, true); // an earlier turn incorrectly filed as advice
  assert.deepEqual(history.repeatBasis(p, 'codex'), {
    readOnly: false,
    task: edit.task,
    parent: edit.id,
  });
  let latest = edit;
  for (let i = 0; i < 12; i++)
    latest = save(repeat, false, {
      repeatedTask: edit.task,
      repeatParent: latest.id,
      version: { count: 1 },
    });
  assert.deepEqual(history.repeatBasis(p, 'codex'), {
    readOnly: false,
    task: edit.task,
    parent: latest.id,
  });
  assert.equal(history.repeatBasis(other, 'codex'), null);
  assert.equal(history.repeatBasis(p, 'claude'), null);
  save('Explain how this works.', true);
  assert.equal(history.repeatBasis(p, 'codex').readOnly, true);
  save(repeat, true, { lockedReadOnly: true });
  assert.equal(history.repeatBasis(p, 'codex').readOnly, true);
  save('Change the heading.', false, { phase: 'stopped' });
  assert.equal(history.repeatBasis(p, 'codex'), null);
  save('Change the heading.', false, { privacyRevision: 'older policy', version: { count: 1 } });
  assert.equal(history.repeatBasis(p, 'codex'), null);
});

test('conversation history survives reopening, isolates projects and providers, and reclaims unreferenced attachments', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'tracecode-chat-history-')),
    p = { snapshot: { origin: path.join(root, 'project1') } },
    other = { snapshot: { origin: path.join(root, 'project2') } };
  const repo = new RequestHistory(root);
  t.after(async () => {
    repo.close();
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  const history = new ChatHistory(repo);
  const row = (provider) => ({
    id: randomUUID(),
    provider,
    task: 'Share the note',
    at: Date.now(),
    phase: 'working',
    blocks: [],
  });
  const a = row('codex');
  history.begin(p, a);
  assert.equal(history.current(p).id, a.id);
  assert.throws(() => history.begin(p, row('claude')), /already in progress/);
  assert.throws(() => repo.remove(p, a.id), /Finish this reply/);
  const data = Buffer.from('A shared note');
  const seen = new SourceWitnesses();
  seen.show('logic.ts', 'earlier', { line: 7, column: 4, text: 'old caption', endsLine: true });
  a.sourceProofs = [];
  const refs = seen.citations('logic.ts:7', a.sourceProofs);
  const one = history.attach(p, a, 'proof.txt', data, 'Proof');
  a.blocks.push({ ...one, kind: 'media', mediaKind: 'file' });
  a.phase = 'complete';
  history.save(p, a);
  const b = row('claude');
  history.begin(other, b);
  const two = history.attach(other, b, 'other.txt', data);
  b.phase = 'complete';
  history.save(other, b);
  assert.notEqual(one.id, two.id);
  assert.equal(history.db().prepare('SELECT count(*) n FROM chat_blobs').get().n, 1);
  assert.equal(history.current(p), null);
  repo.close();
  assert.equal(history.list(p, 'codex').turns[0].blocks[0].caption, 'Proof');
  assert.deepEqual(history.list(other, 'codex').order, []);
  assert.ok(!JSON.stringify(history.list(p, 'codex')).includes('old caption'));
  assert.equal(history.lookup(other, a.id), null);
  const ref = citedSource(
    history.lookup(p, a.id),
    { files: new Map() },
    { file: 'logic.ts', line: 7, citation: refs[0].citation },
  );
  assert.equal(ref.variants[0].lines[0].text, 'old caption');
  assert.deepEqual(history.list(p, 'claude').order, []);
  await assert.rejects(history.media(other, { headers: {} }, {}, one.id, false), /unavailable/);
  repo.remove(p, a.id);
  assert.equal(history.lookup(p, a.id), null);
  assert.equal(history.db().prepare('SELECT count(*) n FROM chat_blobs').get().n, 1);
  repo.remove(other, b.id);
  assert.equal(history.db().prepare('SELECT count(*) n FROM chat_blobs').get().n, 0);
  assert.equal(sharedUrl('http://localhost/test'), null);
  assert.equal(sharedUrl('https://example.org/path'), 'https://example.org/path');
});
