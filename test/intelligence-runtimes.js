import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import os from 'node:os';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { Studio } from '../lib/studio/manager.js';
const root = await mkdtemp(path.join(os.tmpdir(), 'tracecode-app-proof-'));
const studio = new Studio('http://127.0.0.1:4123');
function get(preview, pathname) {
  const url = new URL(preview);
  return new Promise((resolve, reject) =>
    http
      .get(
        { host: '127.0.0.1', port: url.port, path: pathname, headers: { host: url.host } },
        (res) => {
          const chunks = [];
          res.on('data', (b) => chunks.push(b));
          res.on('end', () =>
            resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString() }),
          );
          res.on('error', reject);
        },
      )
      .on('error', reject),
  );
}
async function open(name, files) {
  const dir = path.join(root, name);
  for (const [file, code] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(dir, file)), { recursive: true });
    await writeFile(path.join(dir, file), code);
  }
  await studio.open(dir);
  const r = studio.current.run;
  assert.ok(r);
  await r.job;
  assert.equal(r.status, 'running', r.error || r.output);
  return r;
}
try {
  const flask = await open('orders', {
    'requirements.txt': 'Flask==3.1.2\n',
    'src/orders/__init__.py': '',
    'src/orders/helpers.py':
      'from importlib.metadata import version\ndef greeting(): return "orders "+version("flask")\n',
    'src/orders/api.py':
      'import time\nfrom flask import Flask\nfrom .helpers import greeting\napp=Flask(__name__)\nready=time.monotonic()+1\n@app.get("/")\ndef home():\n    return (greeting(),200,{"Content-Type":"text/plain"}) if time.monotonic()>=ready else ("warming up",503)\n',
  });
  assert.equal(flask.resolved.entryStatus, 200);
  assert.deepEqual(await get(flask.preview.origin, '/'), { status: 200, body: 'orders 3.1.2' });
  console.log(
    'Pinned Flask 3.1.2 with src-layout relative imports waited through HTTP 503 and served the working page.',
  );
  const api = await open('inventory', {
    'svc.py':
      'from fastapi import FastAPI\napp=FastAPI()\n@app.get("/inventory/{item}")\ndef inventory(item: str): return {"item":item}\n',
  });
  assert.equal(api.resolved.entryStatus, 404);
  const row = api.api?.routes.find((r) => r.path === '/inventory/{item}');
  assert.deepEqual(row?.methods, ['GET']);
  assert.equal(row.source.file, 'svc.py');
  assert.equal(row.source.line, 3);
  assert.equal(row.source.hash, studio.current.snapshot.files.get('svc.py').hash);
  assert.deepEqual(JSON.parse((await get(api.preview.origin, '/inventory/parcel')).body), {
    item: 'parcel',
  });
  console.log(
    'A running API without a home page exposed its real registered route, method, handler line and verified file digest.',
  );
} finally {
  await studio.close();
  await rm(root, { recursive: true, force: true, maxRetries: 4 });
}
