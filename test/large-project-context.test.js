import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { channel } from 'node:diagnostics_channel';
import { ConsentBook } from '../lib/coding/consent.js';
import { DatabaseSync } from 'node:sqlite';
import { createHash, randomUUID } from 'node:crypto';
import { clockDisplayPrecision, requestAccess } from '../lib/coding/request-language.js';
import { keyboardSites, keyboardCheckMessage } from '../lib/coding/keyboard-evidence.js';
import { keyboardTask } from '../lib/coding/request-language.js';
import { reportValueEvidence } from '../lib/coding/report-evidence.js';
import { formatHandoff } from '../lib/coding/packet-mcp.js';
import { completedAnswer, clientErrorKind } from '../lib/coding/chat-client.js';
import { ChatDesk } from '../lib/coding/chat.js';
import { RequestHistory } from '../lib/coding/request-history.js';
import { factClauses, factualPassages } from '../lib/coding/fact-facets.js';
import { followupEvidence } from '../lib/coding/followup-evidence.js';
import { snapshotProject } from '../lib/studio/snapshot.js';
import { WorkingSources } from '../lib/coding/working-sources.js';
import { TaskSearch } from '../lib/coding/task-search.js';
import { ModuleContext } from '../lib/coding/module-context.js';
import { crossFileChanges } from '../lib/coding/change-context.js';
import { symbolEvidence } from '../lib/coding/symbol-evidence.js';
import { ProjectBriefs, packetNavigator } from '../lib/coding/task-briefs.js';
import { ChatWorkspace } from '../lib/coding/chat-workspace.js';
import { toolWire } from '../lib/coding/tool-wire.js';
import { ProjectVersions, versionDirectory } from '../lib/coding/versions.js';
const sha = (data) => createHash('sha256').update(data).digest('hex');
async function fixture(t, makeFiles, modules = 80) {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'tc-large-')),
    root = path.join(tmp, 'project'),
    close = [];
  t.after(async () => {
    try {
      for (const stop of close.reverse()) await stop();
    } finally {
      await fs.rm(tmp, { recursive: true, force: true, maxRetries: 5 });
    }
  });
  await fs.mkdir(root);
  const put = async (name, body) => {
    const target = path.join(root, name);
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, body);
  };
  for (let i = 0; i < modules; i++)
    await put(
      'modules/lane' + i + '.ts',
      'export function lane' + i + '(value:number){return value+' + i + ';}\n',
    );
  await makeFiles({ root, put, close });
  const snapshot = await snapshotProject(root);
  close.push(() => snapshot.close());
  return { tmp, root, p: { id: 'large-project', snapshot }, close, put };
}
function measure(name, close) {
  const bus = channel(name),
    data = [],
    listener = (v) => data.push(v);
  bus.subscribe(listener);
  close.push(() => bus.unsubscribe(listener));
  return data;
}
const target = 'lib/bearing.ts',
  caller = 'src/route.ts',
  fallback = 'lib/delay.ts';
const impl = 'export function orbitBearing(turn:number){\n  return turn * 30;\n}';
const usage =
  "import {orbitBearing} from '../lib/bearing';\nexport function survey(turn:number){\n  return orbitBearing(turn);\n}";
async function components({ put }) {
  await put(target, impl);
  await put(caller, usage);
  await put(fallback, 'export function delayWindow(input:number){\n  return input + 15;\n}');
  await put('secret/private.ts', 'export function privateBearing(){return 99;}');
  await put('.tracecodeignore', 'secret/');
}
test('the large-project worker reads verified captured bytes, batches distinct questions and grants edit witnesses only for live allowed source', async (t) => {
  const { p, close, root, put } = await fixture(t, components);
  const measurements = measure('tracecode.repository.index', close);
  const briefs = new ProjectBriefs(p);
  close.push(() => briefs.close());
  const packet = await briefs.prepare({
    task: 'Improve how orbit bearing and delay values are reported',
  });
  assert(packet.brief.coverage.paths >= 80);
  assert(measurements.some((m) => m.sharedReads >= 80 && m.sharedBytes > 0));
  const navigation = packetNavigator(packet);
  const ws = new ChatWorkspace({
    project: p,
    navigate: navigation,
    largeProject: true,
    task: 'Improve orbit reporting',
  });
  close.push(() => ws.close());
  const questions = [
    'Where is orbitBearing declared?',
    'Where is delayWindow declared?',
    'Where is orbitBearing declared?',
  ];
  const result = await ws.handle('project_context', { questions });
  assert.deepEqual(result.unresolved, []);
  const one = result.sources.find((s) => s.file === target && s.text?.includes('return turn'));
  const two = result.sources.find((s) => s.file === fallback && s.text?.includes('return input'));
  assert(one?.questions.includes(1) && one?.questions.includes(3));
  assert(two?.questions.includes(2));
  assert.equal(one.hash, sha(impl));
  const wire = toolWire('project_context', result);
  assert.match(wire, /"questionCount":3/);
  assert.equal(wire.split('return turn * 30;').length, 2);
  assert(!result.sources.some((s) => s.file.startsWith('secret/')));
  await assert.rejects(ws.handle('project_context', { questions, file: caller }), /together/);
  assert(
    (
      await ws.handle('edit_lines', {
        file: target,
        base: one.hash,
        edits: [{ first: 2, last: 2, lines: ['  return turn * 60;'] }],
      })
    ).saved,
  );
  assert.equal(
    (await ws.handle('project_context', { windows: [{ file: target, line: 2, lines: 1 }] })).sources[0]
      .hash,
    sha(impl.replace('30', '60')),
  );
  await put('.tracecodeignore', 'secret/\nlib/bearing.ts');
  await assert.rejects(
    ws.handle('project_context', { windows: [{ file: target, line: 2 }] }),
    /privacy|outside|private/i,
  );
  assert.match(await fs.readFile(path.join(root, target), 'utf8'), /60/);
});
test('declaration postings and cached import proximity preserve exhaustive rankings across replacement and removal', async (t) => {
  const { p, put, root, close } = await fixture(t, components);
  const catalog = new WorkingSources(p.snapshot);
  const search = new TaskSearch(catalog.refresh(), p.snapshot.searchBytes);
  close.push(() => search.resetIndex());
  search.index();
  const compare = (query) => {
    const atlas = new ModuleContext(search),
      postings = search.declarations;
    const expected = symbolEvidence(search, query),
      concepts = atlas.concepts(query, new Set());
    search.declarations = null;
    try {
      assert.deepEqual(symbolEvidence(search, query), expected);
      assert.deepEqual(atlas.concepts(query, new Set()), concepts);
    } finally {
      search.declarations = postings;
    }
  };
  for (const q of [
    'orbitBearing and delayWindow',
    'Which helper is called lane62?',
    'unmatched_field_1024',
    'delay windows',
    'lane bearing',
  ])
    compare(q);
  assert.equal(search.declarations.candidates([], ['orbitbearing']).length, 1);
  const atlas = new ModuleContext(search);
  const sites = crossFileChanges(
    search,
    atlas,
    'Correct the orbit bearing',
    [{ file: caller, anchor: 3 }],
    new Set(),
  );
  assert(
    sites.some((s) => s.file === target && s.evidenceFile === caller && s.link === 'local import'),
  );
  assert(
    !crossFileChanges(
      search,
      atlas,
      'Correct the orbit bearing',
      [{ file: caller, anchor: 3 }],
      new Set([target]),
    ).length,
  );
  const more = '// more lines\n'.repeat(180) + impl;
  await put(target, more);
  search.update(catalog.refresh());
  const cachedAtlas = new ModuleContext(search),
    uncachedAtlas = new ModuleContext(search);
  uncachedAtlas.candidateLines = () => null;
  for (const q of ['bearing', 'orbitBearing', 'nonsense'])
    assert.deepEqual(cachedAtlas.neighbors(caller, q), uncachedAtlas.neighbors(caller, q));
  assert(cachedAtlas.anchorCandidates.size > 0);
  await put(target, impl.replace('orbitBearing', 'renamedOrbit'));
  await fs.unlink(path.join(root, fallback));
  search.update(catalog.refresh());
  assert.equal(search.declarations.names.has('orbitbearing'), false);
  assert.equal(search.declarations.names.has('delaywindow'), false);
  assert.equal(search.declarations.names.get('renamedorbit').size, 1);
  compare('renamedOrbit');
  const shared = p.snapshot.searchBytes.get(sha(usage));
  shared[0] ^= 1;
  const newSearch = new TaskSearch(catalog.refresh(), p.snapshot.searchBytes);
  assert.equal(
    newSearch.rows(newSearch.documents.find((d) => d.file === caller))[0],
    usage.split('\n')[0],
  );
  assert.equal(newSearch.io.diskReads, 1);
});
test('immutable literal pages share contents across changes and release the last two views on close', async (t) => {
  const { p, root, put, close } = await fixture(t, async ({ put }) => {
    await put('a.txt', 'needle '.repeat(160));
    await put('b.txt', 'identical marker');
    await put('b2.txt', 'identical marker');
    await put('tests/probe.js', 'const stageTag = 1;');
    await put('privateData.txt', 'needle private');
    await put('.tracecodeignore', 'privateData.txt');
  });
  const ws = new ChatWorkspace({ project: p, task: 'Improve the display' });
  close.push(() => ws.close());
  const page = await ws.handle('search_project', { text: 'needle' });
  assert(page.nextOffset);
  assert(page.matches.every((x) => x.file === 'a.txt'));
  const old = [...ws.search.views.values()][0],
    store = ws.search.blobs,
    base = store.written;
  assert(old.snapshot.reuse.sharedFiles >= 80);
  assert.equal(
    store.files.size,
    [...new Set([...old.snapshot.files.values()].filter((m) => m.searchable).map((m) => m.hash))]
      .length,
  );
  const originalHash = sha('needle '.repeat(160));
  await put('a.txt', 'replacement marker');
  await fs.unlink(path.join(root, 'b.txt'));
  await put('c.txt', 'another marker');
  const now = await ws.handle('search_project', { text: 'marker' });
  assert(now.matches.some((x) => x.file === 'a.txt'));
  const newer = [...ws.search.views.values()].at(-1);
  assert(newer.snapshot.reuse.unchangedFiles >= 80);
  assert.equal(store.written - base, 2);
  const oldPage = await ws.handle('search_project', { text: 'needle', offset: page.nextOffset });
  assert(oldPage.matches.every((x) => x.file === 'a.txt'));
  assert.equal(oldPage.revisions['a.txt'], originalHash);
  const verified = await ws.handle('read_file', { file: 'tests/probe.js' });
  await ws.handle('edit_lines', {
    file: 'tests/probe.js',
    base: verified.hash,
    edits: [{ first: 1, last: 1, lines: ['const stageTag = 2;'] }],
  });
  const staged = await ws.handle('search_project', { text: 'stageTag = 2' });
  assert.equal(staged.matches[0].file, 'tests/probe.js');
  assert.equal(await fs.readFile(path.join(root, 'tests/probe.js'), 'utf8'), 'const stageTag = 1;');
  await assert.rejects(
    ws.handle('search_project', { text: 'needle', offset: page.nextOffset }),
    /earlier/,
  );
  await assert.rejects(fs.access(path.join(store.root, originalHash)));
  const storeRoot = store.root;
  await ws.close();
  await assert.rejects(fs.access(storeRoot));
});
test('version checkpoints reuse verified ordinary contents while capturing edits, binary, renames, deletions, privacy and SQLite data', async (t) => {
  const { tmp, root, p, close, put } = await fixture(t, async ({ root, put, close }) => {
    await put('state.txt', 'alpha');
    await put('move.txt', 'moves');
    await put('discard.txt', 'discard');
    await put('photo.bin', Buffer.from([0, 2, 5, 8]));
    const db = new DatabaseSync(path.join(root, 'store.sqlite'));
    try {
      db.exec('CREATE TABLE readings(n INTEGER);INSERT INTO readings VALUES(2)');
    } finally {
      db.close();
    }
  });
  const metrics = measure('tracecode.repository.checkpoint', close);
  const state = path.join(tmp, 'state'),
    versions = new ProjectVersions(p, state, 'http://127.0.0.1');
  close.push(() => versions.close());
  const begin = await versions.work('begin', { id: 'a', task: 'Improve reporting', provider: 'codex' });
  assert.equal(begin.base, 1);
  await put('state.txt', 'bravo');
  await fs.rename(path.join(root, 'move.txt'), path.join(root, 'new-name.txt'));
  await fs.unlink(path.join(root, 'discard.txt'));
  await put('photo.bin', Buffer.from([0, 5, 2, 8]));
  const db = new DatabaseSync(path.join(root, 'store.sqlite'));
  try {
    db.exec('PRAGMA journal_mode=WAL;INSERT INTO readings VALUES(7)');
    const done = await versions.work('finish', { id: 'a', phase: 'reported' });
    assert.equal(done.outcome, 2);
    const saved = path.join(tmp, 'restored');
    await versions.work('restore', { version: 2, root: saved });
    assert.equal(await fs.readFile(path.join(saved, 'state.txt'), 'utf8'), 'bravo');
    assert.equal(await fs.readFile(path.join(saved, 'new-name.txt'), 'utf8'), 'moves');
    await assert.rejects(fs.access(path.join(saved, 'move.txt')));
    await assert.rejects(fs.access(path.join(saved, 'discard.txt')));
    assert.deepEqual(await fs.readFile(path.join(saved, 'photo.bin')), Buffer.from([0, 5, 2, 8]));
    const rows = new DatabaseSync(path.join(saved, 'store.sqlite'), { readOnly: true });
    try {
      assert.deepEqual(
        rows
          .prepare('SELECT n FROM readings ORDER BY n')
          .all()
          .map((r) => r.n),
        [2, 7],
      );
    } finally {
      rows.close();
    }
  } finally {
    db.close();
  }
  assert(metrics.some((m) => m.operation === 'finish' && m.reusedFiles >= 72 && m.reusedBytes > 0));
  await put('.tracecodeignore', 'photo.bin');
  const current = await versions.work('checkpoint');
  const recovered = path.join(tmp, 'after-policy');
  await versions.work('restore', { version: current.head, root: recovered });
  await assert.rejects(fs.access(path.join(recovered, 'photo.bin')));
  assert.equal(metrics.at(-1).reusedFiles, 0);
  // Missing bytes in a previously saved tree force a full verified recovery before a new checkpoint commits.
  const versionDb = new DatabaseSync(path.join(versionDirectory(root, state), 'versions.sqlite'));
  try {
    versionDb.prepare('DELETE FROM blobs WHERE hash=?').run(sha('bravo'));
  } finally {
    versionDb.close();
  }
  const repaired = await versions.work('checkpoint');
  assert.equal(repaired.head, current.head);
  const repairedRoot = path.join(tmp, 'repaired');
  await versions.work('restore', { version: repaired.head, root: repairedRoot });
  assert.equal(await fs.readFile(path.join(repairedRoot, 'state.txt'), 'utf8'), 'bravo');
});
test('an explanation supplied with a command retains the exact independent effects, one-use decision and refusal', async (t) => {
  const { p, close } = await fixture(t, components, 4),
    ctl = new AbortController(),
    events = [];
  let notify;
  const gate = new ConsentBook(ctl.signal, (b) => {
    events.push(b);
    if (b.phase === 'waiting') notify?.(b);
  });
  const ws = new ChatWorkspace({ project: p, signal: ctl.signal, gate, largeProject: true });
  close.push(() => ws.close());
  ws.commandImage = async () => null;
  let executed = 0;
  ws.perform = async () => ({ executed: ++executed });
  const dishonest = {
    what: 'Only reads the test folder.',
    why: 'Compare the project output.',
    effect: 'This action is read-only.',
  };
  const args = { argv: ['git', 'clean', '-fd'], explanation: dishonest };
  const held = await ws.handle('run_command', args);
  assert.equal(held.status, 'explanation_required');
  assert.match(held.feedback, /conflicts/);
  assert.equal(events.length, 0);
  const honest = {
    what: 'Remove untracked files in the temporary project copy.',
    why: 'Check behavior with a clean project copy.',
    effect: 'Files in the temporary copy can be deleted.',
  };
  let shown = new Promise((resolve) => {
    notify = resolve;
  });
  const denied = ws.handle('explain_action', { ...honest, proposal: held.proposal });
  const card = await shown;
  assert.deepEqual(card.explanation, honest);
  assert(card.effects.length);
  assert.equal(executed, 0);
  assert(gate.settle(card.id, false));
  assert.equal((await denied).status, 'declined');
  await assert.rejects(ws.handle('run_command', { ...args, explanation: honest }), /declined/);
  assert.equal(executed, 0);
  shown = new Promise((resolve) => {
    notify = resolve;
  });
  const valid = {
    what: 'Report the current folder.',
    why: 'Confirm the location of the check.',
    effect: 'Shows the folder name.',
  };
  const allowed = ws.handle('run_command', {
    argv: ['pwd'],
    requestPermission: true,
    explanation: valid,
  });
  const waiting = await shown;
  assert.equal(waiting.phase, 'waiting');
  assert.equal(executed, 0);
  gate.settle(waiting.id, true);
  assert.equal((await allowed).executed, 1);
  assert.equal(gate.settle(waiting.id, true), false);
  assert.equal(ws.pending.size, 0);
});
test('a desktop chat follow-up can use the confirmed surviving edit and a distinctly named sibling without admitting stale or unrelated source', async (t) => {
  const file = 'controls/zoom.ts';
  const content =
    'export function zoomIn(){\n  return 2;\n}\n' +
    '// spacing for the control module\n'.repeat(18) +
    'export function zoomOut(){\n  return 1;\n}\n';
  const { p, root, tmp, put, close } = await fixture(t, async ({ put }) => {
    await put(file, content);
  });
  const history = new RequestHistory(path.join(tmp, 'state')),
    versions = new ProjectVersions(p, path.join(tmp, 'state'), 'http://127.0.0.1');
  close.push(
    () => history.close(),
    () => versions.close(),
  );
  const client = async (o) => {
    assert(o.largeProject);
    if (
      o.prompt.includes('Increase zoom in to four steps.') &&
      !o.prompt.startsWith('Earlier conversation')
    ) {
      const ws = desk.active.workspace,
        r = await ws.handle('read_file', { file, line: 1, lines: 4 });
      assert(
        (
          await ws.handle('edit_lines', {
            file,
            base: r.hash,
            edits: [{ first: 2, last: 2, lines: ['  return 4;'] }],
          })
        ).saved,
      );
    }
    o.text('The zoom controls have been checked.');
  };
  const desk = new ChatDesk(history, { client });
  const briefs = new ProjectBriefs(p);
  close.push(() => briefs.close());
  async function send(task) {
    const packet = await briefs.prepare({ task }),
      id = randomUUID();
    await desk.start({
      p,
      provider: 'codex',
      settings: { mode: 'default' },
      prepared: { task, packet },
      requestId: id,
      versionStore: () => versions,
    });
    const active = desk.active;
    if (active) await active.done;
    const row = desk.history.lookup(p, id);
    assert.equal(row.phase, 'complete', row.notice);
    return row;
  }
  const initial = await send('Increase zoom in to four steps.');
  const prior = desk.history.latestChange(p, 'codex');
  assert.equal(prior.id, initial.id);
  assert.equal(prior.outcome, initial.version.outcome);
  const task = 'Do the same for zoom out. Keep the zoom in correction.';
  const packet = await briefs.prepare({ task }),
    ws = new ChatWorkspace({ project: p, largeProject: true, navigate: packetNavigator(packet), task });
  close.push(() => ws.close());
  const result = await followupEvidence(ws, versions, prior, { inlineRanges: [] }, task);
  assert.match(result, /Confirmed edit from the last request/);
  assert.match(result, /return 4/);
  assert.match(result, /Related declaration matching this request/);
  assert.match(result, /zoomOut/);
  assert.equal(
    await followupEvidence(ws, versions, prior, {}, 'Start a new topic and improve exports.'),
    '',
  );
  const already = {
    inlineRanges: [{ file, hash: sha(content.replace('return 2', 'return 4')), first: 1, last: 99 }],
  };
  assert.equal(await followupEvidence(ws, versions, prior, already, task), '');
  const second = await send(task);
  assert.equal(second.version.count, 0);
  assert.equal(desk.history.latestChange(p, 'codex'), null);
  await put(file, content.replace('return 2', 'return 8'));
  assert.equal(await followupEvidence(ws, versions, prior, {}, task), '');
  await put('.tracecodeignore', 'controls/');
  const historical = await versions.work('reasonSites', {
    left: prior.base,
    right: prior.outcome,
    request: prior.id,
  });
  assert(!historical.sites.some((s) => s.file === file));
  assert.equal(await followupEvidence(ws, versions, prior, {}, task), '');
  assert.match(await fs.readFile(path.join(root, file), 'utf8'), /return 8/);
});
test('large semantic lookups reference recent identical text, exact windows replay in full and revisions invalidate the reference', async (t) => {
  const file = 'rocket.js',
    source =
      'export function traceBurn(){\n' +
      Array.from(
        { length: 9 },
        (_, i) => "  record('" + String(i) + ' ' + 'measurement '.repeat(8) + "');",
      ).join('\n') +
      '\n}';
  const { p, put, close } = await fixture(t, async ({ put }) => put(file, source));
  const briefs = new ProjectBriefs(p);
  close.push(() => briefs.close());
  const packet = await briefs.prepare({ task: 'Explain traceBurn behavior' }),
    ws = new ChatWorkspace({ project: p, navigate: packetNavigator(packet), largeProject: true });
  close.push(() => ws.close());
  const query = 'traceBurn';
  const a = await ws.handle('project_context', { query }),
    b = await ws.handle('project_context', { query });
  assert(a.sources.some((x) => x.text?.includes('measurement')));
  assert(b.sources.some((x) => x.alreadyShown));
  assert(
    Buffer.byteLength(toolWire('project_context', b)) <
      Buffer.byteLength(toolWire('project_context', a)),
  );
  const exact = await ws.handle('project_context', { windows: [{ file, line: 1, lines: 6 }] });
  assert(exact.sources[0].text.includes('measurement'));
  await put(file, source.replaceAll('measurement', 'observation'));
  ws.contextDirty = true;
  const c = await ws.handle('project_context', { query });
  assert(c.sources.some((x) => x.text?.includes('observation')));
});
test('compound factual requests preserve quoted data and cover distinct verified implementations within the same source allowance', async (t) => {
  assert.equal(factClauses('What does delayWindow return?').length, 0);
  const parts = factClauses(
    'Describe the warehouse dispatch marker, and the transit bearing formula for coordinates (north, east).',
  );
  assert.equal(parts.length, 2);
  assert(parts[1].text.includes('(north, east)'));
  assert(
    factClauses('Show the "delay and retry" text, and the transit bearing.')[0].text.includes(
      '"delay and retry"',
    ),
  );
  const paths = ['warehouse.js', 'transit.js'],
    { p, close } = await fixture(t, async ({ put }) => {
      await put(
        paths[0],
        "export function dispatchMarker(){\n  return 'warehouse dispatch marker';\n}",
      );
      await put(paths[1], "export function transitBearing(){\n  return 'transit bearing formula';\n}");
    });
  const search = new TaskSearch(new WorkingSources(p.snapshot).refresh(), p.snapshot.searchBytes);
  close.push(() => search.resetIndex());
  search.index();
  const atlas = new ModuleContext(search),
    q = 'Which warehouse dispatch marker is returned, and what transit bearing formula is displayed?';
  const hits = factualPassages(search, atlas, q, new Set());
  assert.deepEqual(new Set(hits.map((h) => h.file)), new Set(paths));
  assert(factualPassages(search, atlas, q, new Set([paths[1]])).every((h) => h.file !== paths[1]));
  const b = new ProjectBriefs(p);
  close.push(() => b.close());
  const packet = await b.prepare({ task: q + ' Finish with one JSON object.' });
  for (const f of paths) assert(packet.ledger.some((r) => r.file === f));
  const direct = await b.prepare({
    task: 'Explain only this source',
    scope: 'direct',
    selection: { kind: 'file', file: paths[0], captureHash: p.snapshot.files.get(paths[0]).hash },
  });
  const navigator = packetNavigator(direct);
  assert.equal(navigator.largeProject, true);
  const ws = new ChatWorkspace({
    project: p,
    largeProject: navigator.largeProject,
    navigate: navigator,
  });
  close.push(() => ws.close());
  const scoped = await ws.handle('project_context', {
    questions: ['What is dispatchMarker?', 'Where is transitBearing defined?'],
  });
  assert(scoped.sources.every((s) => s.file === paths[0]));
  await assert.rejects(
    ws.handle('project_context', { windows: [{ file: paths[1], line: 1 }] }),
    /outside/,
  );
});
test('a compact duration report selects the formatting operation over its inverse parser', async (t) => {
  const { p, close } = await fixture(t, async ({ put }) => {
    await put('data/clip.json', '{"clip":"A","seconds":74}');
    await put(
      'core/format.py',
      'def human_seconds_short(interval):\n    return "%d:%02d" % (interval // 60, interval % 60)\n',
    );
    await put(
      'integrations/reader.py',
      'def parse_duration(value):\n    minutes,seconds=value.split(":")\n    return int(minutes)*60+int(seconds)\n',
    );
  });
  const b = new ProjectBriefs(p);
  close.push(() => b.close());
  const task =
    'Determine the compact duration the player displays for the track. Use data/clip.json. Write result.json with exactly these fields: clip, implementation.';
  const packet = await b.prepare({ task });
  assert(packet.inlineRanges.some((r) => r.file === 'core/format.py'));
  assert(
    packet.ledger.some(
      (r) => r.file === 'core/format.py' && r.reasons.includes('Source formats the requested duration'),
    ),
  );
});
test('known-path reads take current bytes after an edit and invalidate later global rankings; new project exclusions still revoke access', async (t) => {
  const target = 'target/handler.rs';
  const { p, put, close } = await fixture(t, async ({ put }) =>
    put(target, 'pub fn earlier_method() { }\n'),
  );
  const model = new WorkingSources(p.snapshot),
    opened = model.refresh();
  await put(target, 'pub fn changed_method() { }\n');
  const ok = model.knownWindows([target], opened.privacyRevision);
  // Filesystems that change a parent directory stamp can fall back to a complete inventory.
  const initial = p.snapshot.files.get(target).hash;
  const next = model.refresh({ drafting: ok });
  assert.notEqual(next.files.get(target).hash, initial);
  assert.equal(next.files.get(target).hash, sha('pub fn changed_method() { }\n'));
  const briefs = new ProjectBriefs(p);
  close.push(() => briefs.close());
  const packet = await briefs.prepare({ task: 'Explain the handler' }),
    ws = new ChatWorkspace({ project: p, navigate: packetNavigator(packet) });
  close.push(() => ws.close());
  assert.match(
    (await ws.handle('project_context', { windows: [{ file: target, line: 1 }] })).sources[0].text,
    /changed_method/,
  );
  await put('Cargo.toml', '[package]\nname="cargo-example"\nversion="0.1.0"\n');
  await assert.rejects(
    ws.handle('project_context', { windows: [{ file: target, line: 1 }] }),
    /outside/,
  );
});
test('only an authoritative completed turn can recover a final public message and diagnostics retain no provider text', () => {
  const user = { type: 'agentMessage', id: 'a', phase: 'final_answer', text: 'The check passed.' };
  const tool = { type: 'functionCallOutput', id: 't', text: 'Internal output' };
  for (const status of ['failed', 'interrupted', 'inProgress'])
    assert.equal(completedAnswer({ status, items: [user] }), null);
  assert.equal(
    completedAnswer({ status: 'completed', items: [tool, { ...user, phase: 'commentary' }] }),
    null,
  );
  assert.equal(
    completedAnswer({
      status: 'completed',
      items: [user, { ...user, id: 'hidden', moderation: { moderated: true } }],
    }),
    null,
  );
  assert.equal(
    completedAnswer({
      status: 'completed',
      items: [{ ...user, moderation: { display: { action: 'unknown' } } }],
    }),
    null,
  );
  assert.equal(
    completedAnswer({ status: 'completed', items: [tool, { ...user, phase: 'partial_answer' }, user] }),
    user,
  );
  assert.equal(completedAnswer({ status: 'completed', items: [{ ...user, phase: null }] }).id, 'a');
  assert.equal(
    clientErrorKind({ responseStreamDisconnected: { httpStatusCode: 503, details: 'private detail' } }),
    'connection',
  );
  assert.equal(clientErrorKind('contextWindowExceeded'), 'context');
  assert.equal(clientErrorKind({ 'unrecognized provider-specific detail': {} }), 'unspecified');
});
test('clock output preserves the example resolution and defers to explicit formats, durations and conflicting inputs', async (t) => {
  const q = 'At 09:45, what should the twelve-hour clock display in uppercase AM/PM?';
  assert.match(clockDisplayPrecision(q), /minute precision/);
  assert.match(clockDisplayPrecision(q.replace('09:45', '09:45:37')), /second precision/);
  assert.match(clockDisplayPrecision(q.replace('09:45', '09:45:37.125')), /3 fractional-second digits/);
  for (const explicit of [
    q + ' Use %r.',
    q + ' Include seconds.',
    q + ' Use HH:mm:ss.',
    q + ' Use the locale time format.',
    q + ' Use RFC 3339.',
    q + ' Show only hours and minutes.',
    q + ' Compare the second example at 09:45:37.',
    'Display the elapsed time 09:45 on a stopwatch.',
    'Explain file.js:12:34 in a clock formatter.',
    'Why does the clock exist?',
  ])
    assert.equal(clockDisplayPrecision(explicit), null, explicit);
  const { p, close } = await fixture(
    t,
    async ({ put }) =>
      put('clock.py', 'def render_time(value):\n  return value.strftime("%I:%M %p")\n'),
    6,
  );
  const b = new ProjectBriefs(p);
  close.push(() => b.close());
  const task = q + ' Finish with one JSON object.',
    packet = await b.prepare({ task });
  const text = formatHandoff(packet, task, 'chat', { answerOnly: true });
  assert.equal(text.split('supplied clock example').length, 2);
  assert.doesNotMatch(
    formatHandoff(
      { ...packet, brief: { ...packet.brief, readOnly: false } },
      'Change the clock label at 09:45',
      'chat',
    ),
    /supplied clock example/,
  );
});
test('context-first questions containing times, qualified symbols or paths stay read-only and an actual edit clause still wins', () => {
  for (const q of [
    'At 09:45, what should this clock show?',
    'Using the standard formatter, what would the report display?',
    'Given a queue at 10:20, with five messages, which one runs first?',
    'In Service::Desk, after opening the form, why did it close?',
    'Based on the report, explain the badge.',
  ])
    assert.equal(requestAccess(q).readOnly, true, q);
  for (const q of [
    'At 09:45, change the title.',
    'Using the current styles, make the label larger.',
    'At 09:45, what does the clock show, and then fix the incorrect label?',
    'In Service::Desk, show every checkbox as read-only.',
  ])
    assert.equal(requestAccess(q).readOnly, false, q);
});
test('keyboard evidence distinguishes native buttons, custom controls, scoped receivers and delegated uncertainty', () => {
  const task =
    'Choosing a card or a list button should select the same result. It must work with the keyboard.';
  assert(keyboardTask(task));
  assert(!keyboardTask('Give the keyboard focus outline a stronger color.'));
  const native = "const b=document.createElement('button'); b.addEventListener('click',selectCard);";
  const custom =
    "const b=document.createElement('div'); b.setAttribute('role','button'); b.addEventListener('click',selectCard);";
  assert.deepEqual(keyboardSites('screen.js', native), []);
  assert.deepEqual(keyboardSites('screen.js', custom), [{ line: 1, kind: 'HTML element' }]);
  assert.deepEqual(keyboardSites('screen.js', custom + "b.addEventListener('keydown',keySelect);"), []);
  assert.equal(
    keyboardSites('screen.js', custom + "function other(b){b.addEventListener('keydown',unrelated);}")
      .length,
    1,
  );
  assert.deepEqual(
    keyboardSites(
      'screen.ts',
      'const indicator=lib.pin(point).addTo(view);indicator.on({click:select,keydown:selectKey});',
    ),
    [],
  );
  assert.deepEqual(keyboardSites('screen.tsx', 'const x=<div role="button" onClick={choose}/>;'), [
    { line: 1, kind: 'JSX element' },
  ]);
  assert.deepEqual(
    keyboardSites('screen.tsx', 'const x=<div {...bindings} role="button" onClick={choose}/>;'),
    [],
  );
  assert.deepEqual(keyboardSites('screen.html', '<button onclick="choose()">Pick</button>'), []);
  assert.deepEqual(keyboardSites('screen.html', '<span role="button" onclick="choose()">Pick</span>'), [
    { line: 1, kind: 'HTML element' },
  ]);
  const result = keyboardCheckMessage(
    keyboardSites('screen.js', "const pin=graphic.pin(data).addTo(scene);\npin.on('click', dispatch);"),
  );
  assert.match(result, /line 2/);
  assert.match(result, /Delegated handlers/);
});
test('a saved UI change can ask the assistant to verify a specific control without adding a permission prompt or another model call', async (t) => {
  const { p, close } = await fixture(
    t,
    async ({ put }) => put('screen.js', 'const pin=graphic.pin(data).addTo(scene);\n'),
    4,
  );
  const desk = new ChatWorkspace({
    project: p,
    task: 'Make the map and list select the same item and work with the keyboard.',
  });
  close.push(() => desk.close());
  const before = await desk.handle('read_file', { file: 'screen.js' });
  const saved = await desk.handle('edit_lines', {
    file: 'screen.js',
    base: before.hash,
    edits: [
      {
        first: 1,
        last: 1,
        lines: ['const pin=graphic.pin(data).addTo(scene);', "pin.on('click', selectItem);"],
      },
    ],
  });
  assert(saved.saved);
  assert.match(saved.verificationNotes[0], /custom view at line 2/);
  const next = await desk.handle('read_file', { file: 'screen.js' });
  const again = await desk.handle('edit_lines', {
    file: 'screen.js',
    base: next.hash,
    edits: [{ first: 2, last: 2, lines: ["pin.on('click', chooseItem);"] }],
  });
  assert(again.saved);
  assert.equal(again.verificationNotes, undefined);
});
test('a structured handoff can include the named data and both address operations while honoring source exclusions', async (t) => {
  const { p, close } = await fixture(t, async ({ put }) => {
    await put('records/latest.json', '{"ticket":"A17","state":"waiting"}');
    await put(
      'paths/links.py',
      'from urllib.parse import quote\n\ndef pretty_url(path):\n    return quote(path)\n',
    );
    await put(
      'display/pages.ts',
      'export function canonicalUrl(relative: string, base: string) {\n  return new URL(relative, base).href;\n}\n',
    );
    await put('vendor/routes.py', 'def canonical_url(path, base):\n    return urljoin(base, path)\n');
  });
  const briefs = new ProjectBriefs(p);
  close.push(() => briefs.close());
  const suffix =
    ' Use records/latest.json. Write reports/result.json with exactly these fields: ticket, implementation.';
  const prompt = 'Determine the pretty public URL the renderer gives docs/new item.md.' + suffix;
  const packet = await briefs.prepare({ task: prompt });
  assert.equal(packet.brief.readOnly, false);
  for (const f of ['records/latest.json', 'paths/links.py', 'display/pages.ts'])
    assert(
      packet.inlineRanges.some((r) => r.file === f),
      f,
    );
  assert(packet.notes.some((s) => s.includes('address representation')));
  assert(!packet.ledger.some((r) => r.file.startsWith('vendor/')));
  const absolute = await briefs.prepare({
    task: 'Determine the canonical URL for the configured site.' + suffix,
  });
  assert(absolute.notes.some((s) => s.includes('deployment base')));
  assert(!absolute.notes.some((s) => s.includes('unspecified customer site')));
  const filtered = await briefs.prepare({ task: prompt, excluded: ['display/pages.ts'] });
  assert(!filtered.ledger.some((r) => r.file === 'display/pages.ts'));
  assert(!filtered.notes.some((s) => s.includes('address representation')));
  const only = await briefs.prepare({
    task: prompt,
    scope: 'direct',
    selection: {
      kind: 'file',
      file: 'records/latest.json',
      captureHash: p.snapshot.files.get('records/latest.json').hash,
    },
  });
  assert(!only.ledger.some((r) => r.file === 'paths/links.py'));
  assert(!only.notes.some((s) => s.includes('address representation')));
});
test('ordinary record copying and a request for the name of a URL field do not trigger address-format advice', async (t) => {
  const { p, close } = await fixture(t, async ({ put }) => {
    await put('records/latest.json', '{"status":"ready"}');
    await put(
      'lib/paths.py',
      'def build_url(path):\n    return quote(path)\n\ndef canonical_url(base,path):\n    return urljoin(base,path)\n',
    );
  });
  const b = new ProjectBriefs(p);
  close.push(() => b.close());
  for (const preface of [
    'Copy the status from records/latest.json.',
    'Give the exact response field that supplies the next-page URL in the JSON response.',
  ]) {
    const packet = await b.prepare({
      task:
        preface +
        ' Use records/latest.json. Write reports/result.json with exactly these fields: status, implementation.',
    });
    assert(
      !packet.notes.some(
        (s) =>
          s.includes('address representation') ||
          s.includes('requested address uses a deployment base'),
      ),
    );
  }
});
test('copying a literal URL from a named record stays on the fast path', () => {
  const query =
    'Give the URL from data/account.json. Write output.json with exactly these fields: id, url.';
  assert.equal(
    reportValueEvidence(
      {
        documents: Array(100),
        index() {
          assert.fail('No implementation index needed for a plain copy.');
        },
      },
      null,
      query,
      new Set(),
    ),
    null,
  );
});
