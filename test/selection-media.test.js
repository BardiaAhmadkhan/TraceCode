import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';
import { mkdir, mkdtemp, writeFile, rm, readFile } from 'node:fs/promises';
import { Store } from '../lib/store.js';
import { startWorkbench } from '../lib/server.js';
import { snapshotProject } from '../lib/studio/snapshot.js';
import { mediaRange } from '../lib/studio/source-media.js';
import { ProjectBriefs } from '../lib/coding/task-briefs.js';
import { CodingDesk } from '../lib/coding/controller.js';
import { formatHandoff } from '../lib/coding/packet-mcp.js';
import { field, span, pack, tid, sid } from './fixtures.js';
test('multi-selection keeps instance-specific measurements, exact style locations, and one shared source range', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'tracecode-sel-test-'));
  let snapshot, briefs;
  t.after(async () => {
    await briefs?.close();
    await snapshot?.close();
    await rm(root, { recursive: true, force: true, maxRetries: 5 });
  });
  await writeFile(path.join(root, 'index.html'), '<button>One</button><button>Two</button>');
  await writeFile(path.join(root, 'ui.css'), '.one {color:red}\n.two {color:blue}');
  snapshot = await snapshotProject(root);
  const p = { id: 'p', snapshot, run: { id: 'r', target: {} }, targets: [] };
  briefs = new ProjectBriefs(p);
  const items = ['One', 'Two'].map((label, i) => {
    const selection = { kind: 'source', file: 'index.html', line: 1, column: i ? 21 : 1 },
      appearance = {
        viewport: [1200, 800],
        box: [50 + i * 50, 40],
        tag: 'button',
        css: { color: i ? 'blue' : 'red' },
        rules: [{ file: 'ui.css', selector: i ? '.two' : '.one' }],
      };
    const pick = briefs.pick(p, { selection, label, evidence: 'source' }, { ...selection, appearance });
    return { selection, label, pickId: pick.pickId };
  });
  const group = { kind: 'group', items },
    task = 'Compare the color and size of both buttons.';
  const packet = await briefs.prepare({ task, selection: group });
  const prompt = formatHandoff(packet, task);
  assert.equal(packet.ledger.filter((r) => r.file === 'index.html').length, 1);
  assert.deepEqual(
    packet.brief.members.map((m) => [m.label, m.appearance.box[0], m.styles[0].first]),
    [
      ['One', 50, 1],
      ['Two', 100, 2],
    ],
  );
  assert.match(prompt, /1\. One · index.html:1:1[\s\S]*\.one · ui.css:1/);
  assert.match(prompt, /2\. Two · index.html:1:21[\s\S]*\.two · ui.css:2/);
  assert.throws(
    () =>
      briefs.prepare({
        task,
        selection: { kind: 'group', items: [{ selection: group, label: 'nested' }] },
      }),
    /each item/,
  );
  const batch = 'b4512841-598d-4631-b1df-59fbca7ab1b5';
  const many = Array.from({ length: 205 }, (_, i) => {
    const selection = items[0].selection,
      label = 'Instance ' + (i + 1);
    const { pickId } = briefs.pick(
      p,
      { selection, label, evidence: 'source' },
      {
        ...selection,
        appearance: {
          viewport: [1200, 800],
          box: [35 + i, 40],
          tag: 'button',
          css: {},
          rules: [],
        },
      },
    );
    return { selection, label, pickId, ...(i < 3 && { batch }) };
  });
  const large = await briefs.prepare({ task, selection: { kind: 'group', items: many } });
  assert.equal(briefs.picks.size, 160);
  assert.deepEqual(
    large.brief.members.map((m) => [m.label, m.appearance.box[0]]),
    many.map((m, i) => [m.label, 35 + i]),
  );
  assert.match(formatHandoff(large, task), /Preview group 1 · selected items 1, 2, 3/);
  assert.equal(large.ledger.filter((r) => r.file === 'index.html').length, 1);
  assert.throws(
    () =>
      briefs.prepare({ task, selection: { kind: 'group', items: [{ ...many[0], batch: 'invalid' }] } }),
    /preview group/,
  );
  assert.throws(() => briefs.releasePicks([many[0].pickId, 'invalid']), /Invalid/);
  assert.equal(briefs.pickEvidence(many[0].pickId).label, 'Instance 1');
  briefs.releasePicks([many[0].pickId, many.at(-1).pickId]);
  assert.equal(briefs.pickEvidence(many[0].pickId), undefined);
  assert.equal(briefs.pickEvidence(many.at(-1).pickId), undefined);
  assert.equal(briefs.pickEvidence(many[1].pickId).label, 'Instance 2');
  assert.equal(briefs.pickEvidence(items[0].pickId).label, 'One');
  p.run.id = 'another';
  assert.throws(() => briefs.prepare({ task, selection: group }), /expired/);
  briefs.pick(
    p,
    { selection: items[0].selection, label: 'New run', evidence: 'source' },
    items[0].selection,
  );
  assert.equal(briefs.pickEvidence(many[0].pickId), undefined);
  assert.equal(briefs.pickOverflow, null);
});
test('a shared recording stays attributed to the selected items with its backend operations and failure', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'tracecode-sel-test-'));
  let snapshot, briefs, store;
  t.after(async () => {
    await briefs?.close();
    store?.close();
    await snapshot?.close();
    await rm(root, { recursive: true, force: true, maxRetries: 5 });
  });
  await writeFile(path.join(root, 'ui.ts'), 'export function submit(){}');
  await writeFile(path.join(root, 'api.ts'), 'export function reserve(){}');
  snapshot = await snapshotProject(root);
  store = new Store({ root, db: ':memory:' });
  const traceId = tid(37);
  const at = (f) => [
    field('code.file.path', f),
    field('code.line.number', 1),
    field('code.column.number', 1),
    field('tracecode.source.sha256', snapshot.files.get(f).hash),
  ];
  store.ingest(
    pack([
      span(1, {
        traceId,
        name: 'Click button',
        attributes: [
          field('tracecode.layer', 'ui'),
          field('tracecode.feature', 'reserve'),
          ...at('ui.ts'),
        ],
      }),
      span(2, {
        traceId,
        parentSpanId: sid(1),
        name: 'Reserve shipment',
        status: { code: 2 },
        attributes: [
          field('tracecode.layer', 'server'),
          field('http.response.status_code', 500),
          ...at('api.ts'),
        ],
      }),
    ]),
  );
  const p = {
    id: 'p',
    targets: [],
    snapshot,
    run: { id: 'r', target: {}, interactions: [traceId] },
    archive: { store },
  };
  briefs = new ProjectBriefs(p);
  const selection = { kind: 'interaction', traceId },
    task = 'Diagnose the failed server request.';
  const result = await briefs.prepare({
    task,
    selection: {
      kind: 'group',
      items: [
        { selection, label: 'First control' },
        { selection, label: 'Second control' },
      ],
    },
  });
  const text = formatHandoff(result, task);
  assert.match(
    text,
    /First control[\s\S]*Reserve shipment[\s\S]*HTTP 500[\s\S]*Second control[\s\S]*Shares the recording of item 1/,
  );
  assert.equal(result.ledger.filter((r) => r.file === 'api.ts').length, 1);
});
test('media byte ranges handle seeking, suffixes and unsatisfiable requests', () => {
  assert.equal(mediaRange(undefined, 100), null);
  assert.deepEqual(mediaRange('bytes=20-34', 100), { first: 20, last: 34 });
  assert.deepEqual(mediaRange('bytes=20-', 100), { first: 20, last: 99 });
  assert.deepEqual(mediaRange('bytes=-4', 100), { first: 96, last: 99 });
  assert.deepEqual(mediaRange('bytes=0-999999999999999999999', 100), { first: 0, last: 99 });
  for (const value of ['bytes=-0', 'bytes=100-', 'bytes=40-20', 'bytes=-', 'bytes=oops'])
    assert.equal(mediaRange(value, 100), false);
  assert.equal(mediaRange('bytes=0-1,7-9', 12), null);
});
test('source, working review, and saved-version media deliver the correct immutable bytes with range and origin checks', async (t) => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'tracecode-media-test-')),
    root = path.join(tmp, 'Demo'),
    state = path.join(tmp, 'history');
  await mkdir(root);
  let desk, app;
  t.after(async () => {
    await desk?.close();
    await app?.close();
    await rm(tmp, { recursive: true, force: true, maxRetries: 5 });
  });
  const png = await readFile(new URL('../web/studio/orbital-survey.png', import.meta.url)),
    file = 'image test.png';
  await writeFile(path.join(root, 'index.html'), '<title>Gallery</title>');
  await writeFile(path.join(root, file), png);
  // Exercise the captured-media path above the separate text-reader limit.
  const video = Buffer.concat([
    await readFile(new URL('./fixtures/selection-motion.webm', import.meta.url)),
    Buffer.alloc(2 * 1024 * 1024),
  ]);
  await writeFile(path.join(root, 'large.webm'), video);
  const key = 'native-test';
  app = await startWorkbench({
    root,
    db: ':memory:',
    port: 0,
    desktop: {
      key,
      versionMedia: (p, req, res, args) => desk.versionStore(p).media(req, res, args),
      review: (name, args) => desk.call(name, args),
    },
  });
  const studio = await app.getStudio();
  desk = new CodingDesk(studio, () => {}, state);
  await studio.open(root);
  const p = studio.current;
  const url = (route, args) =>
    app.origin + '/studio-api/' + route + '?' + new URLSearchParams({ project: p.id, ...args });
  const get = (link, headers = {}, method = 'GET') =>
    fetch(link, { method, headers: { 'x-tracecode-desktop': key, ...headers } });
  await t.test(
    'the authenticated desktop accepts large selections through the live preparation route',
    async () => {
      const selection = {
        kind: 'source',
        file: 'index.html',
        line: 1,
        column: 1,
        captureHash: p.snapshot.files.get('index.html').hash,
      };
      const items = Array.from({ length: 420 }, (_, i) => ({
        selection,
        label: 'Gallery control ' + (i + 1) + ' in the selected view',
        batch: 'b4512841-598d-4631-b1df-59fbca7ab1b5',
      }));
      const body = JSON.stringify({
        project: p.id,
        selection: { kind: 'group', items },
        task: 'Compare these controls.',
        drafting: true,
      });
      assert(Buffer.byteLength(body) > 65536);
      const request = (token) =>
        fetch(url('review/prepareTask', {}), {
          method: 'POST',
          headers: {
            origin: app.origin,
            'content-type': 'application/json',
            'x-tracecode-studio': '1',
            'x-tracecode-desktop': token,
          },
          body,
        });
      assert.equal((await request('incorrect')).status, 403);
      const response = await request(key);
      assert.equal(response.status, 200);
      const packet = await response.json();
      assert.equal(packet.brief.members.length, 420);
      assert.match(formatHandoff(packet, 'Compare these controls.'), /420\. Gallery control 420/);
    },
  );
  const describe = async (f) =>
    (await (await get(url('source', { view: 'reader', file: f }))).json()).media;
  const meta = await describe(file),
    vm = await describe('large.webm');
  assert.equal(vm.bytes, video.length);
  assert.equal(meta.mime, 'image/png');
  assert.ok(vm.bytes > 2 * 1024 * 1024);
  const image = url('media', { file, hash: meta.hash }),
    movie = url('media', { file: 'large.webm', hash: vm.hash });
  const headers = await get(movie, {}, 'HEAD');
  assert.equal(headers.status, 200);
  assert.equal(headers.headers.get('content-length'), String(video.length));
  assert.equal(headers.headers.get('accept-ranges'), 'bytes');
  const range = await get(movie, { Range: 'bytes=133-866' });
  assert.equal(range.status, 206);
  assert.equal(range.headers.get('content-range'), 'bytes 133-866/' + video.length);
  assert.deepEqual(Buffer.from(await range.arrayBuffer()), video.subarray(133, 867));
  assert.equal((await get(movie, { Range: 'bytes=' + video.length + '-' })).status, 416);
  assert.equal((await get(image, { 'Sec-Fetch-Dest': 'document' })).status, 403);
  assert.equal((await get(image, { Origin: 'http://unrelated.example' })).status, 403);
  assert.equal((await fetch(image)).status, 403);
  assert.equal((await get(url('media', { file, hash: 'stale' }))).status, 404);
  const versions = desk.versionStore(p);
  await versions.work('begin', { id: 'asset', task: 'Change the picture', provider: 'codex' });
  const revised = Buffer.concat([png, Buffer.from('revision')]);
  await writeFile(path.join(root, file), revised);
  const saved = await versions.work('finish', { id: 'asset', phase: 'closed' });
  const diff = await versions.work('diff', { left: saved.base, right: saved.outcome, file });
  assert.equal(diff.format, 'media');
  const archive = (version, hash) => url('version-media', { file, version, hash });
  assert.deepEqual(Buffer.from(await (await get(image)).arrayBuffer()), png);
  const savedPart = await get(archive(saved.outcome, diff.media.right.hash), { Range: 'bytes=-8' });
  assert.equal(savedPart.status, 206);
  assert.deepEqual(Buffer.from(await savedPart.arrayBuffer()), Buffer.from('revision'));
  assert.equal((await get(archive(saved.base, diff.media.right.hash))).status, 404);
  const scan = await desk.call('changes', { project: p.id }),
    change = await desk.call('change', { project: p.id, id: scan.id, file });
  assert.equal(change.media.version, saved.outcome);
  assert.equal(change.media.left.hash, meta.hash);
  await writeFile(path.join(root, file), 'another change');
  await assert.rejects(desk.call('change', { project: p.id, id: scan.id, file }), /changed after/);
});
