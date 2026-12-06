import assert from 'node:assert/strict';
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { snapshotProject } from '../lib/studio/snapshot.js';
import { ProjectVersions } from '../lib/coding/versions.js';
// Both saved versions execute the real TypeScript service and its own SQLite database.
const parent = await mkdtemp(path.join(os.tmpdir(), 'tracecode-version-engine-'));
const project = path.join(parent, 'parcel-counter');
let snapshot, store;
function reserve(origin) {
  const url = new URL(origin);
  return new Promise((resolve, reject) => {
    const request = http.request(
      {
        hostname: '127.0.0.1',
        port: url.port,
        path: '/api/parcels',
        method: 'POST',
        headers: { host: url.host, origin: url.origin, 'content-length': '0' },
      },
      (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => (body += chunk));
        res.on('end', () => {
          try {
            assert.equal(res.statusCode, 201);
            resolve(JSON.parse(body).id);
          } catch (e) {
            reject(e);
          }
        });
      },
    );
    request.setTimeout(15000, () => request.destroy(Error('Reservation timed out')));
    request.on('error', reject);
    request.end();
  });
}
try {
  await cp(fileURLToPath(new URL('../examples/studio/parcel-counter', import.meta.url)), project, {
    recursive: true,
  });
  snapshot = await snapshotProject(project);
  store = new ProjectVersions({ snapshot }, path.join(parent, 'history'), 'http://127.0.0.1:34941');
  await store.work('begin', {
    id: 'numbering',
    task: 'Start new parcel numbers at 101.',
    provider: 'codex',
  });
  const file = path.join(project, 'server.ts'),
    before = await readFile(file, 'utf8');
  assert.ok(before.includes('return Number(result.lastInsertRowid);'));
  await writeFile(
    file,
    before.replace(
      'return Number(result.lastInsertRowid);',
      'return 100 + Number(result.lastInsertRowid);',
    ),
  );
  const finished = await store.work('finish', { id: 'numbering', phase: 'reported' });
  const pair = await store.startPair(finished.base, finished.outcome),
    deadline = Date.now() + 210000;
  let sides;
  do {
    sides = store.state(pair.id).sides;
    for (const s of Object.values(sides)) if (s.error) throw Error(s.error);
    if (sides.left.preview && sides.right.preview) break;
    await new Promise((r) => setTimeout(r, 300));
  } while (Date.now() < deadline);
  assert.ok(sides.left.preview && sides.right.preview, 'Both saved services started');
  assert.deepEqual(
    await Promise.all([reserve(sides.left.preview), reserve(sides.right.preview)]),
    [1, 101],
  );
  assert.equal(await reserve(sides.right.preview), 102);
  assert.equal(await reserve(sides.left.preview), 2);
  console.log(
    'Two saved TypeScript services ran concurrently. Independent SQLite reservations returned 1, 2 and 101, 102.',
  );
} finally {
  await store?.close();
  await snapshot?.close();
  await rm(parent, { recursive: true, force: true, maxRetries: 5 });
}
