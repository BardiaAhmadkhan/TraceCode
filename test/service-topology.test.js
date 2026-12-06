import test from 'node:test';
import { EventEmitter } from 'node:events';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { parser } from '@lezer/python';
import { topologyFiles, writeFixture } from './service-fixture.mjs';
import { ImageProject } from '../lib/studio/image-project.js';
import { snapshotProject } from '../lib/studio/snapshot.js';
import { planProject, projectChoices } from '../lib/studio/planner.js';
import { clientBindings } from '../lib/studio/client-endpoints.js';
import { nodeListener, goListener, pythonListener, imagePorts } from '../lib/studio/http-listeners.js';
import {
  EndpointStartup,
  connectionsOf,
  endpointKey,
  publicRoutes,
  serviceRequest,
  serviceRedirect,
  serviceCookie,
  requestCookies,
} from '../lib/studio/project-endpoints.js';
async function plan(files) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'tracecode-boundary-test-'));
  let snapshot;
  try {
    await writeFixture(fs, path, root, files);
    snapshot = await snapshotProject(root);
    return await planProject(snapshot);
  } finally {
    await snapshot?.close();
    await fs.rm(root, { recursive: true, force: true, maxRetries: 5 });
  }
}
for (const layout of ['standalone', 'shared', 'integrated', 'separate'])
  test('first-open ownership and captured declarations for ' + layout, async () => {
    const choices = projectChoices(await plan(topologyFiles(layout)));
    assert.equal(choices.length, 1);
    assert.equal(choices[0].entry, layout === 'integrated' ? 'compose.yaml' : 'client/index.html');
    const endpoints = connectionsOf(choices[0]);
    assert.equal(endpoints.length, 2);
    assert.equal(new Set(endpoints.map((e) => e.key)).size, 2);
    assert.equal(
      new Set(endpoints.map((e) => e.id)).size,
      ['shared', 'integrated'].includes(layout) ? 1 : 2,
    );
    for (const e of endpoints) {
      assert.ok(e.routes.some((r) => r.prefix === '/v1'));
      assert.ok(e.listener?.source);
    }
    const first = endpoints.find((e) => e.routes.some((r) => r.port === 14801));
    assert.ok(first.routes.some((r) => r.definitions?.includes('client/settings.js')));
    if (layout === 'standalone') {
      assert.equal(first.listener.port, 14801);
      assert.equal(first.listener.source, 'components/red/server.mjs');
    }
    if (layout === 'integrated') assert.ok(endpoints.every((e) => e.id === choices[0].id));
  });
test('a shared port never breaks a tie across independent candidates and a closer workspace retains its own peer', async () => {
  const files = topologyFiles('separate');
  files['other/compose.yaml'] = files['cluster/0/compose.yaml'];
  files['other/code/entry.mjs'] = files['cluster/0/code/entry.mjs'];
  const ambiguous = await plan(files);
  const app = ambiguous.find((t) => t.entry === 'client/index.html');
  assert.deepEqual(
    connectionsOf(app).map((s) => s.service),
    ['calendar'],
  );
  assert.ok(projectChoices(ambiguous).length >= 3);
  const groups = Object.fromEntries(
    Object.entries(topologyFiles('separate')).map(([k, v]) => ['workspace/' + k, v]),
  );
  groups['separate/compose.yaml'] = files['other/compose.yaml'];
  groups['separate/code/entry.mjs'] = files['other/code/entry.mjs'];
  const scoped = projectChoices(await plan(groups));
  assert.equal(scoped.length, 2);
  assert.equal(connectionsOf(scoped.find((t) => t.entry === 'workspace/client/index.html')).length, 2);
});
test('captured module binding follows aliases, literal defaults, shared suffixes and a unique TypeScript import', () => {
  const files = new Map(
    Object.entries({
      'env.ts': "export const site='http://localhost:'+15931;",
      'web.ts':
        "import {site as root} from './env.js'; const path=root+'/tickets/'; fetch(path+ticket); fetch(isOld?root+'/stable':root+'/stable'); fetch(isOld?root+'/bad':root+'/other');",
    }),
  );
  const routes = clientBindings(files);
  assert.deepEqual(routes.map((r) => r.prefix).sort(), ['/stable', '/tickets']);
  assert.ok(routes.every((r) => r.definitions?.includes('env.ts')));
  assert.equal(
    clientBindings(
      new Map([
        [
          'bad.js',
          "const capital='http://localhost:15931';function f(fetch){fetch('http://localhost:15931/bad')}",
        ],
      ]),
    ).length,
    0,
  );
  assert.equal(
    clientBindings(
      new Map([
        ['a.ts', "import {x} from './b';export const y=x;fetch(y);"],
        ['b.ts', "import {y} from './a';export const x=y;/* http://localhost:15931 */"],
      ]),
    ).length,
    0,
  );
});
test('literal proxy rewrites preserve the upstream path and unsupported transformations abstain', () => {
  const proxy = (body) =>
    clientBindings(
      new Map([
        [
          'vite.config.ts',
          "export default {server:{proxy:{'/stock':{target:'http://localhost:15931'," + body + '}}}};',
        ],
      ]),
    );
  const mapped = proxy("rewrite: p=>p.replace(/^\\/stock/,'/api')");
  assert.deepEqual(
    mapped.map((r) => [r.relative, r.prefix, r.upstream]),
    [[true, '/stock', '/api']],
  );
  assert.deepEqual(proxy('rewrite: p=>p.replace(/^\\/stock/,someValue)'), []);
  assert.deepEqual(proxy('rewrite: p=>p.toUpperCase()'), []);
  assert.deepEqual(
    proxy("pathRewrite:{'^/stock':''}").map((r) => r.upstream),
    [''],
  );
});
test('HTTP listener proof follows reached modules and distinguishes comments, build stages, UDP and conditional code', () => {
  const files = new Map([
    ['main.mjs', "import {start} from './listener.mjs';start();"],
    [
      'listener.mjs',
      "import {createServer} from 'node:http';export function start(){const p=15931;createServer().listen(p);}",
    ],
  ]);
  const node = nodeListener(files.get('main.mjs'), 'main.mjs', files);
  assert.deepEqual([node.port, node.source], [15931, 'listener.mjs']);
  for (const text of [
    "import net from 'node:net';net.createServer().listen(15931);",
    "import http from 'http';if(false)http.createServer().listen(15931);",
    "import http from 'http';function unused(){http.createServer().listen(15931);}",
    "import http from 'http';enabled&&http.createServer().listen(15931);",
    "import http from 'http';let p=15931;http.createServer().listen(p);",
  ])
    assert.equal(nodeListener(text, 'm.mjs'), undefined);
  const go =
    'package main\nimport transport "net/http"\nfunc main(){boot()}\nfunc boot(){transport.ListenAndServe(":15931",nil)}';
  assert.equal(goListener(go, 'cmd/main.go').port, 15931);
  assert.equal(goListener(go.replace('boot()}', 'if false {boot()}}'), 'm.go'), undefined);
  assert.equal(
    goListener('package main\nfunc main(){println("http.ListenAndServe")}', 'm.go'),
    undefined,
  );
  const recipe =
    'FROM node:24 AS build\nEXPOSE 9090\nFROM node:24 AS web\nRUN <<END\nEXPOSE 3555\nEND\nEXPOSE 8123/tcp 8124/udp\nFROM web AS production\nEXPOSE 8125';
  assert.deepEqual(
    imagePorts(recipe, 'Dockerfile').map((p) => [p.port, p.line]),
    [
      [8123, 7],
      [8125, 9],
    ],
  );
  const py = (source) => {
    const tree = parser.parse(source);
    return pythonListener(source, 'main.py', tree, [], null);
  };
  const server =
    'import http.server as hs\nimport os\nport=int(os.getenv("PORT","15931"))\nwith hs.ThreadingHTTPServer(("localhost",port),Handler) as srv:\n    srv.serve_forever()';
  assert.equal(py(server).port, 15931);
  assert.equal(py(server.replace('with hs.', 'if override:\n    port=unknown\nwith hs.')), undefined);
  assert.equal(py(server.replace('with hs.', 'hs=None\nwith hs.')), undefined);
});
test('private routing retains endpoint identity, relative redirect base and browser cookie scope', () => {
  const first = {
    key: endpointKey('a', 'store', 8100),
    id: 'a',
    service: 'store',
    internalPort: 8100,
    routes: [{ origin: 'http://localhost:8101', prefix: '/api', upstream: '/v1', relative: true }],
  };
  const second = { ...first, key: endpointKey('b', 'store', 8100), id: 'b' };
  const app = { companions: [first, second] };
  assert.equal(publicRoutes(app).length, 2);
  assert.deepEqual(serviceRequest(app, '/.tracecode/service/v1/item'), { denied: true });
  const base = '/.tracecode/services/' + first.key;
  const hit = serviceRequest(app, base + '/v1/invoices/4');
  assert.equal(hit.service, first);
  assert.equal(serviceRedirect('../summary?paid=1', hit), base + '/v1/summary?paid=1');
  assert.equal(serviceRedirect('http://elsewhere.invalid/v1/item', hit), undefined);
  assert.deepEqual(serviceRequest(app, base + '/v10'), { denied: true });
  const cookie = serviceCookie(
    'session=one; Domain=localhost; Path=/v1; HttpOnly; SameSite=Strict',
    hit,
    true,
  );
  assert.ok(cookie.endsWith('Path=' + base + '/v1'));
  assert.match(cookie, /HttpOnly; SameSite=Strict/);
  const host = serviceCookie('__Host-Http-session=s; Path=/; Secure; HttpOnly', hit, true).split(
    ';',
  )[0];
  const header = 'local=z; ' + cookie.split(';')[0] + '; ' + host;
  assert.equal(requestCookies(header, first.key, false), 'session=one; __Host-Http-session=s');
  assert.equal(requestCookies(header, second.key, false), '');
  assert.equal(requestCookies(header, undefined), 'local=z');
  assert.equal(serviceCookie('__Host-session=bad; Domain=localhost; Path=/; Secure', hit, true), null);
  assert.equal(serviceCookie('local=z; Path=/; HttpOnly', hit, false), 'local=z; HttpOnly; Path=/');
});

test('startup admission releases only the requested endpoint and promptly drops cancelled waiters', async () => {
  const startup = new EndpointStartup([{ key: 'first' }, { key: 'second' }]);
  const messages = Array.from({ length: 24 }, () => new EventEmitter());
  const waits = messages.map((r, i) => startup.wait(i % 2 ? 'first' : 'second', r));
  assert.equal(startup.wait('first', new EventEmitter()), false);
  messages[0].emit('close');
  assert.equal(await waits[0], false);
  const extra = new EventEmitter(),
    last = startup.wait('second', extra);
  startup.finish('first');
  assert.equal(await waits[1], true);
  assert.equal(startup.wait('first', new EventEmitter()), true);
  startup.close();
  assert.equal(await last, false);
  assert.equal(startup.waiting, 0);
  assert.ok(messages.every((m) => m.listenerCount('close') === 0));
});

test('only distinct verified launch stages renew cold-start requests and every waiter keeps an absolute deadline', async () => {
  const links = [{ key: 'receipt' }];
  let now = 0;
  const timers = new Map();
  let serial = 0;
  const clock = {
    now: () => now,
    schedule: (fn, ms) => {
      const id = ++serial;
      timers.set(id, { fn, at: now + ms });
      return id;
    },
    unschedule: (id) => timers.delete(id),
  };
  const advance = (by) => {
    const end = now + by;
    for (;;) {
      const due = [...timers].filter(([, v]) => v.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
      if (!due) break;
      now = due[1].at;
      timers.delete(due[0]);
      due[1].fn();
    }
    now = end;
  };
  const launch = new EndpointStartup(links, clock),
    p = launch.wait('receipt', new EventEmitter());
  advance(70000);
  launch.progress('upstream', 'scanning');
  advance(60000);
  assert.equal(launch.waiting, 1);
  launch.finish('receipt');
  assert.equal(await p, true);
  const frozen = new EndpointStartup(links, clock),
    stalled = frozen.wait('receipt', new EventEmitter());
  frozen.progress('same', 'building');
  for (let i = 0; i < 6; i++) {
    advance(60000);
    frozen.progress('same', 'building');
  }
  assert.equal(await stalled, false);
  const limited = new EndpointStartup(links, clock),
    bounded = limited.wait('receipt', new EventEmitter());
  for (let i = 0; i < 10; i++) {
    limited.progress('service-' + i, 'scanning');
    advance(60000);
  }
  assert.equal(await bounded, false);
  const cancelled = new EndpointStartup(links, clock),
    socket = new EventEmitter(),
    held = cancelled.wait('receipt', socket);
  cancelled.progress('first', 'installing');
  socket.emit('close');
  assert.equal(await held, false);
  assert.equal(timers.size, 0);
  assert.equal(cancelled.rearm.size, 0);
});

test('a verified primary bridge is reused, while a frontend waiting on a later peer remains eligible for the normal probe', async () => {
  const session = { signal: new AbortController().signal, log: () => {} };
  const run = new ImageProject(null, null, {}, session);
  let published = 0;
  const opened = { bridge: {}, ready: { method: 'HEAD', status: 200 } };
  run.privateBridge = async () => {
    throw Error('The web process is still waiting for a peer');
  };
  assert.equal(
    await run.probeEarlyPrimary('portal', 8000, async () => {
      published++;
    }),
    null,
  );
  assert.equal(run.bridge, undefined);
  assert.equal(published, 0);
  run.privateBridge = async (name, port, primary) => {
    assert.deepEqual([name, port, primary], ['portal', 8000, true]);
    return opened;
  };
  assert.equal(
    await run.probeEarlyPrimary('portal', 8000, async () => {
      assert.equal(run.bridge, opened.bridge);
      published++;
    }),
    opened,
  );
  assert.equal(published, 1);
});

test('closing or cancelling during primary readiness cannot publish a late preview', async () => {
  for (const stopping of ['closing', 'aborted']) {
    const controller = new AbortController();
    const run = new ImageProject(null, null, {}, { signal: controller.signal });
    const pending = Promise.withResolvers();
    run.privateBridge = () => pending.promise;
    let publishes = 0;
    const result = run.probeEarlyPrimary('site', 8080, async () => {
      publishes++;
    });
    if (stopping === 'closing') run.closing = true;
    else controller.abort();
    pending.resolve({ bridge: {} });
    assert.equal(await result, null);
    assert.equal(run.bridge, undefined);
    assert.equal(publishes, 0);
  }
});
