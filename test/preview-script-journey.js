import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { snapshotProject } from '../lib/studio/snapshot.js';
import { startPreview } from '../lib/studio/preview.js';

export async function previewScriptJourney(browser) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'tracecode-model-viewer-'));
  const context = await browser.newContext();
  let snapshot, gateway;
  try {
    const local = 'globalThis.loadedEditions = (globalThis.loadedEditions || 0) + 1;';
    const digest = (alg, bytes) => alg + '-' + createHash(alg).update(bytes).digest('base64');
    const publisher = 'https://cdn.jsdelivr.net/npm/three@0.128.0/build/three.min.js';
    const rootUrl = 'https://unpkg.com/fixture-mesh@1.2.3/';
    const packageFiles = {
      'entry.mjs': 'export {label} from "./parts/revision.mjs";',
      'parts/revision.mjs': 'export const label="mesh fixture";',
      'texture.bin': 'sample texture bytes',
    };
    const published = new Map(
      Object.entries(packageFiles).map(([file, body]) => [
        'https://cdn.jsdelivr.net/npm/fixture-mesh@1.2.3/' + file,
        body,
      ]),
    );
    published.set(
      rootUrl + '?meta',
      JSON.stringify({
        package: 'fixture-mesh',
        version: '1.2.3',
        prefix: '/',
        files: Object.entries(packageFiles).map(([file, data]) => ({
          path: '/' + file,
          size: Buffer.byteLength(data),
          integrity: digest('sha256', data),
        })),
      }),
    );
    await writeFile(
      path.join(dir, 'index.html'),
      '<title>Mesh viewer</title><script src="https://assets.example.invalid/1.2.3/kit.js" integrity="' +
        digest('sha384', local) +
        '" crossorigin="anonymous"></script><script type="importmap">' +
        JSON.stringify({ imports: { fixture: rootUrl + 'entry.mjs' } }) +
        '</script><script type="module">import {label} from "fixture";globalThis.packageLabel=label;</script>',
    );
    await writeFile(path.join(dir, 'kit.js'), local);
    const vertices = new Float32Array([-0.8, -0.8, 0, 0.8, -0.8, 0, 0, 0.8, 0]);
    const uv = new Float32Array([0.5, 0.5, 0.5, 0.5, 0.5, 0.5]);
    const buffer = Buffer.concat([Buffer.from(vertices.buffer), Buffer.from(uv.buffer)]);
    const model = {
      asset: { version: '2.0' },
      scene: 0,
      scenes: [{ nodes: [0] }],
      nodes: [{ mesh: 0 }],
      meshes: [{ primitives: [{ attributes: { POSITION: 0, TEXCOORD_0: 1 }, material: 0 }] }],
      buffers: [{ uri: 'triangle.bin', byteLength: buffer.length }],
      images: [{ uri: 'albedo.png' }],
      textures: [{ source: 0 }],
      materials: [{ pbrMetallicRoughness: { baseColorTexture: { index: 0 } } }],
      bufferViews: [
        { buffer: 0, byteOffset: 0, byteLength: vertices.byteLength, target: 34962 },
        { buffer: 0, byteOffset: vertices.byteLength, byteLength: uv.byteLength, target: 34962 },
      ],
      accessors: [
        {
          bufferView: 0,
          componentType: 5126,
          count: 3,
          type: 'VEC3',
          min: [-0.8, -0.8, 0],
          max: [0.8, 0.8, 0],
        },
        { bufferView: 1, componentType: 5126, count: 3, type: 'VEC2' },
      ],
    };
    await writeFile(path.join(dir, 'triangle.gltf'), JSON.stringify(model));
    await writeFile(path.join(dir, 'triangle.bin'), buffer);
    await writeFile(
      path.join(dir, 'albedo.png'),
      Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNg+M/wHwAEAQH/cetH5QAAAABJRU5ErkJggg==',
        'base64',
      ),
    );
    snapshot = await snapshotProject(dir);
    gateway = await startPreview(
      {
        snapshot,
        target: { adapter: 'static', dir: '', entry: 'index.html' },
        telemetry() {},
        previewPackageOptions: {
          scan: async () => {},
          fetcher: async (url) =>
            published.has(url) ? new Response(published.get(url)) : new Response('', { status: 404 }),
        },
      },
      'http://127.0.0.1:4123',
    );
    const external = [];
    await context.route('**/*', (r) => {
      if (new URL(r.request().url()).origin === gateway.origin) return r.continue();
      external.push(r.request().url());
      return r.abort();
    });
    const page = await context.newPage();
    await page.goto(gateway.origin);
    const observation = await page.evaluate(
      async ({ publisher, sha256, sha512, wrong }) => {
        const load = (url, sri, method = 'property', proofLast = false) =>
          new Promise((resolve) => {
            const script = document.createElement('script');
            const proof = () => {
              if (sri) script.setAttribute('integrity', sri);
            };
            if (!proofLast) proof();
            if (method === 'property') script.src = url;
            else script.setAttribute('src', url);
            if (proofLast) proof();
            script.onload = () => resolve(true);
            script.onerror = () => resolve(false);
            document.head.append(script);
          });
        const parserRuns = window.loadedEditions;
        const sha256Run = await load('https://mirror.example.invalid/a/different-name.js', sha256);
        const sha512Run = await load(
          'https://mirror.example.invalid/b/kit.js',
          sha512,
          'attribute',
          true,
        );
        const copies = window.loadedEditions;
        const loaded = await load(publisher, '');
        const revision = window.THREE?.REVISION;
        const unpinned = await load(publisher.replace('@0.128.0', '@latest'), '');
        const mismatch = await load(publisher, wrong);
        const description = await (await fetch('triangle.gltf')).json();
        const bytes = await (await fetch(description.buffers[0].uri)).arrayBuffer();
        const vertices = new Float32Array(bytes, 0, description.accessors[0].count * 3);
        const uv = new Float32Array(bytes, description.bufferViews[1].byteOffset);
        const texture = await new THREE.TextureLoader().loadAsync(
          description.images[description.textures[0].source].uri,
        );
        const canvas = document.createElement('canvas'),
          gl = canvas.getContext('webgl');
        let pixel = null;
        if (gl && loaded) {
          const engine = new THREE.WebGLRenderer({ canvas, context: gl });
          const mesh = new THREE.BufferGeometry();
          mesh.setAttribute('position', new THREE.BufferAttribute(vertices, 3));
          mesh.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
          const material = new THREE.MeshBasicMaterial({ map: texture });
          try {
            const scene = new THREE.Scene(),
              camera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0.1, 10);
            camera.position.z = 1;
            scene.add(new THREE.Mesh(mesh, material));
            engine.setSize(32, 32);
            engine.render(scene, camera);
            const rgba = new Uint8Array(4);
            gl.readPixels(16, 16, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, rgba);
            pixel = Array.from(rgba);
          } finally {
            mesh.dispose();
            material.dispose();
            engine.dispose();
            engine.forceContextLoss();
          }
        }
        texture.dispose();
        return {
          parserRuns,
          copies,
          sha256Run,
          sha512Run,
          loaded,
          revision,
          unpinned,
          mismatch,
          vertices: vertices.length,
          webgl: !!gl,
          pixel,
        };
      },
      {
        publisher,
        sha256: digest('sha256', local),
        sha512: digest('sha512', local),
        wrong: digest('sha384', 'different release'),
      },
    );
    assert.equal(await page.evaluate(() => window.packageLabel), 'mesh fixture');
    const texture = await page.evaluate(
      async (url) => (await fetch(url)).text(),
      rootUrl + 'texture.bin',
    );
    assert.equal(texture, 'sample texture bytes');
    assert.equal(observation.parserRuns, 1);
    assert.equal(observation.copies, 3);
    assert.ok(observation.sha256Run && observation.sha512Run && observation.loaded);
    assert.equal(observation.revision, '128');
    assert.equal(observation.unpinned, false);
    assert.equal(observation.mismatch, false);
    assert.equal(observation.vertices, 9);
    if (observation.webgl) assert.deepEqual(observation.pixel, [0, 255, 0, 255]);
    assert.deepEqual(external, []);
    return observation;
  } finally {
    await context.close();
    await gateway?.close();
    await snapshot?.close();
    await rm(dir, { recursive: true, force: true });
  }
}
