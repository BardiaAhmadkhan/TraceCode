import { once } from 'node:events';
import { enableWal } from '../lib/sqlite-journal.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import { Store } from '../lib/store.js';
import { workspace, tid } from './fixtures.js';

test('leaves an existing application database intact when selected as an archive', (t) => {
  const { root } = workspace(t),
    db = path.join(root, 'application.sqlite');
  let app = new DatabaseSync(db);
  app.exec("CREATE TABLE inventory(item TEXT); INSERT INTO inventory VALUES ('parcel')");
  app.close();
  assert.throws(() => new Store({ root, db }), /not a TraceCode/);
  app = new DatabaseSync(db);
  try {
    assert.deepEqual(
      app
        .prepare('SELECT name FROM sqlite_schema WHERE type=?')
        .all('table')
        .map((r) => r.name),
      ['inventory'],
    );
    assert.equal(app.prepare('SELECT item FROM inventory').get().item, 'parcel');
    assert.equal(app.prepare('PRAGMA user_version').get().user_version, 0);
    assert.equal(app.prepare('PRAGMA journal_mode').get().journal_mode, 'delete');
  } finally {
    app.close();
  }
});

test('independent writers can retry the same spans and add separate traces without data loss', async (t) => {
  const { root } = workspace(t),
    db = path.join(root, 'traces.sqlite');
  const write = (id) =>
    new Promise((resolve, reject) => {
      const worker = new Worker(new URL('./archive-writer.js', import.meta.url), {
        workerData: { root, db, id },
      });
      worker.on('error', reject);
      worker.on('exit', (code) => (code ? reject(new Error('Writer exit ' + code)) : resolve()));
    });
  await Promise.all([write(2), write(3), write(4)]);
  const store = new Store({ root, db });
  try {
    for (const n of [1, 2, 3, 4]) assert.equal(store.records(tid(n)).length, 20);
    assert.equal(store.sql.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
  } finally {
    store.close();
  }
});

test('journal promotion retries after another writer releases its reserved lock', async (t) => {
  const { root } = workspace(t),
    file = path.join(root, 'contention.sqlite');
  const db = new DatabaseSync(file);
  db.exec('PRAGMA busy_timeout=0; CREATE TABLE records(id INTEGER PRIMARY KEY)');
  const worker = new Worker(
    [
      "const {parentPort,workerData}=require('node:worker_threads');",
      "const {DatabaseSync}=require('node:sqlite');",
      "const peer=new DatabaseSync(workerData);peer.exec('PRAGMA busy_timeout=2000; BEGIN IMMEDIATE; INSERT INTO records VALUES(1)');",
      "parentPort.once('message',()=>setTimeout(()=>{peer.exec('COMMIT');peer.close();parentPort.close();},120));",
      "parentPort.postMessage('locked');",
    ].join(' '),
    { eval: true, workerData: file, execArgv: [] },
  );
  try {
    await once(worker, 'message');
    assert.throws(
      () => db.exec('PRAGMA journal_mode=WAL'),
      (e) => (e.errcode & 255) === 5,
    );
    worker.postMessage('release');
    enableWal(db, 2000);
    assert.equal(db.prepare('PRAGMA journal_mode').get().journal_mode, 'wal');
    assert.equal(db.prepare('SELECT count(*) AS n FROM records').get().n, 1);
  } finally {
    await worker.terminate();
    db.close();
  }
});
