import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { snapshotProject } from '../lib/studio/snapshot.js';
import { ProjectVersions } from '../lib/coding/versions.js';
import { digest } from '../lib/coding/files.js';

test('version comparison verifies the full write chain across external changes, restart, owner and pair boundaries', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'tracecode-edit-evidence-')),
    work = path.join(root, 'project'),
    state = path.join(root, 'state');
  let snap, store, other;
  t.after(async () => {
    await other?.close();
    await store?.close();
    await snap?.close();
    await rm(root, { recursive: true, force: true, maxRetries: 4 });
  });
  await mkdir(work);
  for (const file of ['confirmed', 'between', 'after', 'observed'])
    await writeFile(path.join(work, file), 'old');
  snap = await snapshotProject(work);
  const p = { snapshot: snap },
    origin = 'http://127.0.0.1:4139';
  store = new ProjectVersions(p, state, origin);
  other = new ProjectVersions(p, state, origin);
  const id = 'tracked',
    record = (file, before, after) =>
      store.work('recordEdit', {
        id,
        file,
        before: before === null ? null : digest(before),
        after: digest(after),
      });
  await store.work('begin', { id, task: 'Update labels', provider: 'codex', trackEdits: true });
  await assert.rejects(
    other.work('recordEdit', { id, file: 'observed', before: digest('old'), after: digest('new') }),
    /closed/,
  );
  for (const file of ['confirmed', 'between', 'after']) {
    await writeFile(path.join(work, file), 'first');
    await record(file, 'old', 'first');
  }
  await writeFile(path.join(work, 'between'), 'independent');
  await writeFile(path.join(work, 'between'), 'last');
  await record('between', 'independent', 'last');
  await writeFile(path.join(work, 'confirmed'), 'last');
  await record('confirmed', 'first', 'last');
  await writeFile(path.join(work, 'after'), 'external');
  await writeFile(path.join(work, 'observed'), 'external');
  await writeFile(path.join(work, 'new'), 'created');
  await record('new', null, 'created');
  const done = await store.work('finish', {
    id,
    phase: 'reported',
    trackingComplete: true,
    report: { summary: 'Done', checks: [] },
  });
  const pair = { left: done.base, right: done.outcome, request: id };
  const diff = await store.work('diff', pair);
  const kinds = Object.fromEntries(diff.rows.map((r) => [r.file, r.attribution]));
  assert.deepEqual(kinds, {
    after: 'mixed',
    between: 'mixed',
    confirmed: 'confirmed',
    new: 'confirmed',
    observed: 'observed',
  });
  assert.equal((await store.work('diff', { ...pair, file: 'between' })).attribution, 'mixed');
  await assert.rejects(record('confirmed', 'last', 'late'), /closed/);
  await store.close();
  store = new ProjectVersions(p, state, origin);
  assert.deepEqual((await store.work('diff', pair)).rows, diff.rows);
  assert.ok(
    (await store.work('diff', { ...pair, left: pair.right, right: pair.left })).rows.every(
      (r) => !r.attribution,
    ),
  );
  assert.ok(
    (await store.work('diff', { left: pair.left, right: pair.right })).rows.every(
      (r) => !r.attribution,
    ),
  );
  await store.work('begin', { id: 'legacy', provider: 'claude', task: 'Earlier workflow' });
  await writeFile(path.join(work, 'observed'), 'legacy edit');
  const old = await store.work('finish', { id: 'legacy', phase: 'closed' });
  assert.ok(
    (await store.work('diff', { left: old.base, right: old.outcome, request: 'legacy' })).rows.every(
      (r) => !r.attribution,
    ),
  );
  await store.work('begin', {
    id: 'partial',
    provider: 'codex',
    task: 'Interrupted',
    trackEdits: true,
  });
  await writeFile(path.join(work, 'observed'), 'another edit');
  const partial = await store.work('finish', { id: 'partial', phase: 'interrupted' });
  assert.ok(
    (
      await store.work('diff', { left: partial.base, right: partial.outcome, request: 'partial' })
    ).rows.every((r) => !r.attribution),
  );
});
