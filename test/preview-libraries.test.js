import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { get } from 'node:http';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { snapshotProject } from '../lib/studio/snapshot.js';
import { startPreview } from '../lib/studio/preview.js';
import { isBundledScript, localizeScriptTags } from '../lib/studio/preview-libraries.js';
import { previewScriptPath } from '../lib/studio/guest/script-resolution.js';
import { planProject, projectChoices } from '../lib/studio/planner.js';

const publisher = 'https://cdnjs.cloudflare.com/ajax/libs/three.js/r128/three.min.js';
const id = '9274bbcec8d96168626c732b5d31c775aa8cfb7eaa0599bec0c175908a2c1ce2';
const address = 'https://assets.example.invalid/kit/1.2.3/kit.min.js';
const proof = (bytes, algo) => algo + '-' + createHash(algo).update(bytes).digest('base64');

function request(origin, pathname, method = 'GET', headers = {}) {
  const base = new URL(origin);
  return new Promise((resolve, reject) => {
    get(
      {
        host: '127.0.0.1',
        port: base.port,
        path: pathname,
        method,
        headers: { host: base.host, ...headers },
      },
      async (r) => {
        try {
          const list = [];
          for await (const b of r) list.push(b);
          resolve({ status: r.statusCode, headers: r.headers, body: Buffer.concat(list) });
        } catch (e) {
          reject(e);
        }
      },
    ).on('error', reject);
  });
}

test('only exact releases and executable resource attributes identify an installed classic browser library', () => {
  for (const uri of [
    publisher,
    publisher + '#tag',
    '//cdn.jsdelivr.net/npm/three@0.128.0/build/three.min.js',
    'https://unpkg.com/three@0.128.0/build/three.min.js',
  ])
    assert.ok(isBundledScript(uri), uri);
  for (const uri of [
    publisher.replace('r128', 'r127'),
    publisher + '?version=latest',
    publisher.replace('.com/', '.com.example.invalid/'),
    publisher.replace('https://', 'https://user@'),
    'http://cdn.invalid/three.min.js',
  ])
    assert.equal(isBundledScript(uri), false, uri);
  assert.equal(isBundledScript(publisher, 'module'), false);
  assert.equal(isBundledScript(publisher, '', proof('another release', 'sha512')), false);
  assert.ok(
    isBundledScript(
      publisher,
      '',
      'sha384-CI3ELBVUz9XQO+97x6nwMDPosPR5XvsxW2ua7N1Xeygeh1IxtgqtCkGfQY9WWdHu',
    ),
  );
  const from = 'http://p-test.localhost:1234';
  const doc =
    '<a href="' +
    publisher +
    '">Docs</a><link rel="preload" as="script" href="' +
    publisher +
    '"><script src="' +
    publisher +
    '" defer crossorigin="anonymous" integrity="sha384-original"></script><script type="module" src="' +
    publisher +
    '"></script>';
  const result = localizeScriptTags(doc, from, false);
  assert.equal(result.split('/.tracecode/libraries/' + id + '.js').length - 1, 2);
  assert.ok(result.includes('<a href="' + publisher + '">Docs</a>'));
  assert.ok(result.includes('defer crossorigin="anonymous" integrity="sha384-original"'));
  assert.ok(
    result.includes(
      '<script type="module" src="' + from + '/.tracecode/packages/cdnjs/three.js@r128/three.min.js"',
    ),
  );
  assert.equal(
    localizeScriptTags('<p>https://example.invalid</p>', from, true),
    '<p>https://example.invalid</p>',
  );
});

test('verified preview scripts and captured model data use the isolated gateway and preserve exact bytes', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'tracecode-preview-libraries-'));
  let snap, preview;
  try {
    const kit = 'globalThis.kit = { value: 42 };',
      privateKit = 'globalThis.sibling=true;',
      hidden = 'globalThis.hidden=true;';
    const model = JSON.stringify({
      asset: { version: '2.0' },
      buffers: [{ uri: 'mesh.bin', byteLength: 4 }],
    });
    const bin = Buffer.from([1, 2, 3, 4]);
    for (const [f, v] of Object.entries({
      'site/index.html': '<title>Viewer</title><script src="' + publisher + '"></script>',
      'site/vendor/kit.min.js': kit,
      'site/.draft/kit.min.js': hidden,
      'sibling/kit.min.js': privateKit,
      'site/mesh.gltf': model,
      'site/mesh.bin': bin,
      'site/mesh.glb': bin,
      'site/material.ktx2': bin,
    })) {
      await mkdir(path.dirname(path.join(root, f)), { recursive: true });
      await writeFile(path.join(root, f), v);
    }
    snap = await snapshotProject(root);
    preview = await startPreview(
      {
        snapshot: snap,
        target: { adapter: 'static', dir: 'site', entry: 'site/index.html' },
        telemetry() {},
      },
      'http://127.0.0.1:4111',
    );
    const origin = preview.origin;
    const page = await request(origin, '/');
    assert.ok(page.body.toString().includes(origin + '/.tracecode/libraries/' + id + '.js'));
    assert.ok(page.headers['content-security-policy'].includes("script-src 'self'"));
    assert.ok(!page.headers['content-security-policy'].includes('cloudflare'));
    const lib = await request(origin, '/.tracecode/libraries/' + id + '.js');
    assert.equal(createHash('sha256').update(lib.body).digest('hex'), id);
    assert.equal(lib.headers['content-type'], 'text/javascript');
    assert.equal((await request(origin, '/.tracecode/libraries/' + id + '.js', 'HEAD')).body.length, 0);
    assert.equal((await request(origin, '/.tracecode/libraries/' + id + '.js', 'POST')).status, 405);
    for (const algorithm of ['sha256', 'sha384', 'sha512']) {
      const route = previewScriptPath(address, origin, '', proof(kit, algorithm), {}, true);
      assert.equal((await request(origin, route)).body.toString(), kit);
      for (const other of [hidden, privateKit])
        assert.equal(
          (
            await request(
              origin,
              previewScriptPath(address, origin, '', proof(other, algorithm), {}, true),
            )
          ).status,
          404,
        );
    }
    const wrong = previewScriptPath(
      address,
      origin,
      '',
      proof(kit, 'sha256') + ' ' + proof(privateKit, 'sha512'),
      {},
      true,
    );
    assert.equal((await request(origin, wrong)).status, 404);
    const a = await request(origin, '/mesh.gltf');
    assert.equal(a.headers['content-type'], 'model/gltf+json');
    assert.equal(a.body.toString(), model);
    for (const [file, mime] of [
      ['mesh.bin', 'application/octet-stream'],
      ['mesh.glb', 'model/gltf-binary'],
      ['material.ktx2', 'image/ktx2'],
    ]) {
      const r = await request(origin, '/' + file, 'GET', { Range: 'bytes=1-2' });
      assert.equal(r.status, 206);
      assert.equal(r.headers['content-range'], 'bytes 1-2/4');
      assert.equal(r.headers['content-type'], mime);
      assert.deepEqual(r.body, bin.subarray(1, 3));
    }
    assert.equal((await request(origin, '/absent.gltf')).status, 404);
  } finally {
    await preview?.close();
    await snap?.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('a browser-native frontend can use a bundled script and still abstains on a missing renderer version', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'tracecode-renderer-plan-'));
  try {
    await writeFile(
      path.join(root, 'package.json'),
      JSON.stringify({ scripts: { dev: 'vite' }, devDependencies: { vite: '4.5.0' } }),
    );
    for (const [url, expected] of [
      [publisher, true],
      [publisher.replace('r128', 'r127'), false],
    ]) {
      await writeFile(
        path.join(root, 'index.html'),
        '<script src="' + url + '"></script><script>document.title="Viewer";</script>',
      );
      const snap = await snapshotProject(root);
      try {
        const [entry] = projectChoices(await planProject(snap));
        assert.equal(!!entry.browserBuild, expected);
      } finally {
        await snap.close();
      }
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
