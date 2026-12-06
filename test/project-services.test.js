import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { composePlan } from '../lib/studio/compose.js';
import { connectServices } from '../lib/studio/service-discovery.js';
import { serviceLayer } from '../lib/studio/image-project.js';
import { projectionTar } from '../lib/studio/archive.js';
import { snapshotProject } from '../lib/studio/snapshot.js';
import { localEngines, knownEngine } from '../lib/studio/engine-providers.js';
import { imageIdentity, accountFile } from '../lib/studio/service-identity.js';
import { entry } from '../lib/studio/archive.js';
import { command } from '../lib/studio/process.js';
import { allocateLease } from '../lib/studio/leases.js';

const composition = [
  'services:',
  '  store:',
  '    image: postgres:15-alpine',
  '    container_name: ledger-db',
  '    networks: [private]',
  '    volumes: ["store:/var/lib/postgresql/data", "./seed.sql:/docker-entrypoint-initdb.d/seed.sql"]',
  '    healthcheck: {test: ["CMD", "pg_isready"], interval: 8s, timeout: 2s, retries: 4}',
  '  api:',
  '    build: .',
  '    ports: ["127.0.0.1:7443:8080"]',
  '    command: \'node "src/serve app.js"\'',
  '    networks: [private]',
  '    depends_on: {store: {condition: service_healthy}}',
  '    volumes: ["./src:/app/src:ro"]',
  'networks: {private: {driver: bridge}}',
  'volumes: {store: {}}',
].join('\n');
function tarEntries(bytes) {
  const rows = [];
  for (let i = 0; i < bytes.length && bytes[i];) {
    const block = bytes.subarray(i, i + 512),
      text = (s, e) => block.subarray(s, e).toString().split('\0')[0];
    const size = parseInt(text(124, 136), 8);
    rows.push({
      name: text(0, 100),
      type: text(156, 157),
      link: text(157, 257),
      data: bytes.subarray(i + 512, i + 512 + size),
    });
    i += 512 + 512 * Math.ceil(size / 512);
  }
  return rows;
}
test('Compose inputs become private captured files and directories, and health dependencies keep their authored settings', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'tracecode-services-'));
  t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 5 }));
  for (const [file, data] of Object.entries({
    'service/Dockerfile': 'FROM node:24',
    'service/src/serve app.js': 'console.log(42)',
    'service/seed.sql': 'select 42;',
    'service/src/.env': 'PRIVATE_TEST_SETTING=example',
  })) {
    await fs.mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await fs.writeFile(path.join(root, file), data);
  }
  const snapshot = await snapshotProject(root);
  t.after(() => snapshot.close());
  const spec = composePlan(composition, 'service', snapshot.files);
  assert.deepEqual(spec.serviceNames, ['store', 'api']);
  assert.equal(spec.primary, 'api');
  const [db, api] = spec.services;
  assert.deepEqual(api.published, [{ port: 7443, target: 8080 }]);
  assert.deepEqual(api.command, ['node', 'src/serve app.js']);
  assert.equal(api.conditions.store, 'service_healthy');
  assert.equal(db.alias, 'ledger-db');
  assert.equal(db.health.probe.Interval, 8e9);
  const layer = tarEntries(Buffer.concat([...serviceLayer('local:fixture', db)]));
  assert.match(
    layer[0].data.toString(),
    /HEALTHCHECK --interval=8s --timeout=2s --retries=4 CMD \["pg_isready"\]/,
  );
  const links = tarEntries(layer[1].data);
  assert.deepEqual(
    links.map(({ name, type, link }) => [name, type, link]),
    [['docker-entrypoint-initdb.d/seed.sql', '2', '/.tracecode-inputs/p1/content']],
  );
  for (const [mount, expected] of [
    [db.mounts[1], ['content', 'select 42;']],
    [api.mounts[0], ['serve app.js', 'console.log(42)']],
  ]) {
    const blocks = [];
    for await (const b of projectionTar(snapshot, mount)) blocks.push(b);
    const rows = tarEntries(Buffer.concat(blocks));
    assert.deepEqual(
      rows.map((r) => [r.name, r.data.toString()]),
      [expected],
    );
  }
  await fs.writeFile(path.join(snapshot.root, 'service/seed.sql'), 'select 99;');
  await assert.rejects(async () => {
    for await (const _ of projectionTar(snapshot, db.mounts[1])) {
    }
  }, /match|changed/);
});
test('unknown compose topology, host paths, excluded inputs and opaque shell overrides retain their blockers', () => {
  const files = new Map([
    ['service/Dockerfile', {}],
    ['service/src/app.js', {}],
    ['service/seed.sql', {}],
  ]);
  for (const [a, b] of [
    ['driver: bridge', 'external: true'],
    ['networks: [private]', 'networks: [private, other]'],
    ['./src:/app/src:ro', '/private:/app/src:ro'],
    ['./src:/app/src:ro', './absent:/app/src:ro'],
    ['./src:/app/src:ro', './src:/proc/config:ro'],
    ['node "src/serve app.js"', 'node entry.js && echo side'],
  ]) {
    assert.throws(() => composePlan(composition.replace(a, b), 'service', files));
  }
});
test('only unique declared endpoints attach a private service and comments do not supply a binding', async () => {
  const front = {
    id: 'front',
    entry: 'workspace/client/package.json',
    dir: 'workspace/client',
    adapter: 'oci',
    view: 'web',
    framework: 'vite',
  };
  const service = (dir, id) => ({
    id,
    entry: dir + '/compose.yml',
    dir,
    kind: 'Compose application',
    composition: {
      port: 8080,
      primary: 'api',
      services: [{ name: 'api', published: [{ port: 7443, target: 8080 }] }],
    },
  });
  async function connect(code, stacks) {
    const app = { ...front };
    await connectServices(
      { files: new Map([['workspace/client/src/api.js', { size: code.length }]]) },
      [app, ...stacks],
      async () => code,
    );
    return app.companion;
  }
  const api = service('workspace/backend', 'server');
  assert.equal(
    (await connect('const API_URL = env || "http://localhost:7443/v1";', [api])).id,
    'server',
  );
  assert.equal(
    (
      await connect('const API_URL = "http://localhost:7443/v1"', [
        service('workspace/engineering/delivery', 'renamed'),
      ])
    ).id,
    'renamed',
  );
  assert.equal(await connect('/* const API_URL = "http://localhost:7443/v1" */', [api]), undefined);
  assert.equal(await connect('const API_URL = "https://other.invalid:7443/v1"', [api]), undefined);
  assert.equal(await connect('const API_URL = "http://localhost:7444/v1"', [api]), undefined);
  assert.equal(
    await connect('const API_URL = "http://localhost:7443/v1"', [
      api,
      service('workspace/api', 'second'),
    ]),
    undefined,
  );
});
test('all supported provider endpoints have recoverable lease identities on their host platforms', async () => {
  const platforms = [
    ['win32', 'C:\\Users\\sample'],
    ['darwin', '/Users/sample'],
    ['linux', '/home/sample'],
  ];
  const keys = new Set();
  for (const [platform, home] of platforms)
    for (const p of localEngines({
      platform,
      home,
      uid: 1000,
      env: { ProgramFiles: 'C:\\Program Files' },
      exists: () => false,
    })) {
      assert.ok(knownEngine(p.key));
      assert.ok(!p.prefix.some((s) => /^tcp:|^ssh:/i.test(s)));
      keys.add(p.key);
    }
  assert.ok(keys.has('colima') && keys.has('orbstack'));
  assert.equal(knownEngine('remote'), false);
  // Exercise the two receipts that older macOS opens rejected, without requiring a local daemon.
  for (const key of ['colima', 'orbstack']) {
    const lease = await allocateLease();
    try {
      await lease.engine({ key });
    } finally {
      await fs.rm(path.join(lease.dir, 'engine-' + key), { force: true });
      await lease.release();
    }
  }
});

test('terminal input streams accept synchronous and asynchronous byte producers or reject invalid input before spawning', async () => {
  function* chunks() {
    yield Buffer.from('one');
    yield Buffer.from('two');
  }
  async function* delayed() {
    yield* chunks();
  }
  for (const input of [chunks(), delayed(), Buffer.from('onetwo')]) {
    assert.equal(
      (
        await command(process.execPath, ['-e', 'process.stdin.pipe(process.stdout)'], { input })
      ).toString(),
      'onetwo',
    );
  }
  await assert.rejects(command('nonexistent-program', [], { input: {} }), /iterable of byte chunks/);
});

test('runtime identities come from the image and never select its root account', () => {
  const passwd = 'root:x:0:0:root:/root:/bin/sh\nengine:x:77:55:Application:/var/lib/engine:/bin/sh\n';
  const bytes = Buffer.concat([...entry('passwd', Buffer.from(passwd), 0o644), Buffer.alloc(1024)]);
  assert.equal(accountFile(bytes, 'passwd'), passwd);
  assert.equal(accountFile(bytes, 'group'), undefined);
  assert.deepEqual(imageIdentity({ Cmd: ['engine-server'] }, 'registry/unit:2', passwd), {
    user: '77:55',
    owner: '77:55',
  });
  assert.deepEqual(imageIdentity({ User: 'engine:workers' }, 'image', passwd, 'workers:x:66:\n'), {
    user: 'engine:workers',
    owner: '77:66',
  });
  assert.deepEqual(imageIdentity({ User: '0:0', Cmd: ['root'] }, 'image', passwd), {
    user: '1000:1000',
    owner: '1000:1000',
  });
});
