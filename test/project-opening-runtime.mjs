import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { existsSync } from 'node:fs';
import { once } from 'node:events';
import { createServer, request } from 'node:http';
import { chromium } from 'playwright-core';
import { Studio } from '../lib/studio/manager.js';
import { startPreview } from '../lib/studio/preview.js';
import { snapshotProject } from '../lib/studio/snapshot.js';
import { planProject, projectChoices } from '../lib/studio/planner.js';
import { call } from '../lib/studio/engine.js';

const oci = process.argv.includes('--oci');
const root = await mkdtemp(path.join(os.tmpdir(), 'tracecode-service-opening-'));
const expected = 'Paper lantern';
const serverCode = [
  "const {createServer}=require('node:http'), {readFileSync}=require('node:fs');",
  "createServer(async(q,r)=>{if(q.url==='/'){r.end('ready');return;}const parts=[];for await(const c of q)parts.push(c);",
  "r.setHeader('Content-Type','application/json');r.end(JSON.stringify({name:readFileSync('/data/name.txt','utf8'),method:q.method,body:Buffer.concat(parts).toString(),auth:q.headers.authorization==='Bearer fixture-only'}));}).listen(8139,'0.0.0.0');",
].join('\n');
const assets = {
  'client/index.html':
    '<!doctype html><html lang="en"><title>Warehouse</title><h1>Warehouse</h1><button>Look up stock</button><output></output><script src="./client.js"></script></html>',
  'client/client.js':
    "const API_URL='http://localhost:18139/catalog';document.querySelector('button').onclick=async()=>{const r=await fetch(API_URL+'/item');document.querySelector('output').textContent=(await r.json()).name;};",
  'backend/data/name.txt': expected,
  'backend/src/service entry.cjs': serverCode,
  'backend/compose.yaml': [
    'services:',
    '  api:',
    '    image: node:24.12.0-bookworm-slim',
    '    container_name: stock-api',
    '    command: \'node "/app/service entry.cjs"\'',
    '    ports: ["18139:8139"]',
    '    networks: [private]',
    '    volumes: ["./src:/app:ro", "./data/name.txt:/data/name.txt:ro"]',
    '    depends_on: {catalog: {condition: service_healthy}}',
    '  catalog:',
    '    image: node:24.12.0-bookworm-slim',
    '    networks: [private]',
    '    command: ["node","-e","setInterval(()=>{},60000)"]',
    '    healthcheck: {test: ["CMD","node","-e","process.exit(0)"], interval: 1s, timeout: 2s, retries: 6}',
    'networks: {private: {driver: bridge}}',
  ].join('\n'),
};
let snapshot, studio, preview, browser, backend, provider, lease;
try {
  for (const [file, bytes] of Object.entries(assets)) {
    const full = path.join(root, file);
    await mkdir(path.dirname(full), { recursive: true });
    await writeFile(full, bytes);
  }
  let origin;
  if (oci) {
    studio = new Studio('http://127.0.0.1:40122');
    await studio.open(root);
    const p = studio.current;
    assert.equal(p.run?.target.entry, 'client/index.html');
    lease = p.snapshot.lease.id;
    await p.run.job;
    provider = p.snapshot.provider;
    assert.equal(p.run.status, 'running', p.run.error);
    assert.equal(
      p.run.serviceRun?.status,
      'running',
      p.run.serviceRun?.error || p.run.engineIssue?.message,
    );
    origin = p.run.preview.origin;
  } else {
    snapshot = await snapshotProject(root);
    const [target] = projectChoices(await planProject(snapshot));
    assert.equal(target.entry, 'client/index.html');
    assert.equal(target.companion.service, 'api');
    backend = createServer(async (req, res) => {
      const parts = [];
      for await (const c of req) parts.push(c);
      res.setHeader('content-type', 'application/json');
      res.end(
        JSON.stringify({
          name: expected,
          method: req.method,
          body: Buffer.concat(parts).toString(),
          auth: req.headers.authorization === 'Bearer fixture-only',
        }),
      );
    });
    backend.listen(0, '127.0.0.1');
    await once(backend, 'listening');
    const bridge = {
      request: (method, url, headers, body) =>
        new Promise((resolve, reject) => {
          const q = request(
            { method, hostname: '127.0.0.1', port: backend.address().port, path: url, headers },
            async (r) => {
              const chunks = [];
              try {
                for await (const c of r) chunks.push(c);
                resolve({ status: r.statusCode, headers: r.headers, body: Buffer.concat(chunks) });
              } catch (e) {
                reject(e);
              }
            },
          );
          q.on('error', reject);
          q.end(body);
        }),
    };
    preview = await startPreview(
      { snapshot, target, telemetry: () => {}, serviceRun: { status: 'running', runner: { bridge } } },
      'http://127.0.0.1:40122',
    );
    origin = preview.origin;
  }
  const executablePath = [
    process.env.TRACECODE_BROWSER,
    chromium.executablePath(),
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
    '/usr/bin/chromium',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  ].find((x) => x && existsSync(x));
  browser = await chromium.launch({ headless: true, executablePath });
  const page = await browser.newPage();
  const external = [];
  page.on('request', (r) => {
    if (new URL(r.url()).hostname === 'localhost') external.push(r.url());
  });
  await page.goto(origin);
  await page.getByRole('button', { name: 'Look up stock' }).click();
  await page.getByText(expected, { exact: true }).waitFor();
  const post = await page.evaluate(async () => {
    const req = new Request('http://localhost:18139/catalog/order', {
      method: 'POST',
      body: 'three items',
      headers: { authorization: 'Bearer fixture-only' },
    });
    return (await fetch(req)).json();
  });
  assert.deepEqual(post, { name: expected, method: 'POST', body: 'three items', auth: true });
  const xhr = await page.evaluate(
    () =>
      new Promise((resolve, reject) => {
        const x = new XMLHttpRequest();
        x.open('GET', 'http://localhost:18139/catalog/item');
        x.onload = () => resolve(JSON.parse(x.responseText).name);
        x.onerror = reject;
        x.send();
      }),
  );
  assert.equal(xhr, expected);
  assert.deepEqual(external, []);
  assert.equal(
    await page.evaluate(async () => (await fetch('/.tracecode/service/unrelated')).status),
    403,
  );
  console.log(
    JSON.stringify({
      profile: oci ? 'live local OCI' : 'local HTTP bridge',
      click: true,
      requestBody: true,
      authorization: true,
      xhr: true,
      unrelatedRouteDenied: true,
      hostRequests: external.length,
    }),
  );
} finally {
  await browser?.close();
  await preview?.close();
  if (backend) await new Promise((r) => backend.close(r));
  await snapshot?.close();
  await studio?.close();
  if (oci && provider && lease) {
    for (const query of [
      ['ps', '-aq'],
      ['volume', 'ls', '-q'],
      ['network', 'ls', '-q'],
      ['image', 'ls', '-q'],
    ])
      assert.equal(
        (await call(provider, [...query, '--filter', 'label=org.tracecode.session=' + lease]))
          .toString()
          .trim(),
        '',
      );
  }
  await rm(root, { recursive: true, force: true, maxRetries: 5 });
}
