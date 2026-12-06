import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { cases, measure, withFiles } from './compose-workspace-cases.mjs';
import { layeredFiles, surfaceFiles } from './layered-compose-fixture.mjs';
import { composePlan } from '../lib/studio/compose.js';
import { composeLiteral } from '../lib/studio/compose-values.js';
import { composePort, expandPort } from '../lib/studio/compose-inputs.js';
import { networkLayout } from '../lib/studio/compose-networks.js';
import { loadCompose } from '../lib/studio/compose-model.js';
import { planProject, projectChoices } from '../lib/studio/planner.js';
import { snapshotProject } from '../lib/studio/snapshot.js';
import { runtimePlan } from '../lib/reasoning/runtime-plan.js';
import { matchChoice, launchChoice } from '../lib/studio/project-library.js';
const root = fileURLToPath(new URL('..', import.meta.url));
test('the normal first-open planner qualifies every layered workspace contract', async () => {
  const r = await measure(root);
  assert.equal(r.total, cases.length);
  assert.deepEqual(
    r.outcomes.filter((o) => !o.passed),
    [],
  );
});
async function planned(files) {
  return withFiles(files, async (root) => {
    const s = await snapshotProject(root);
    try {
      return await planProject(s);
    } finally {
      await s.close();
    }
  });
}
test('per-field provenance follows an override and movement of an included module', async () => {
  const [t] = projectChoices(await planned(layeredFiles()));
  const gateway = t.composition.services.find((s) => s.name === 'gateway'),
    dispatch = t.composition.services.find((s) => s.name === 'dispatch');
  assert.deepEqual(gateway.fieldSources.environment, { file: 'compose.override.yml', line: 3 });
  assert.equal(dispatch.mounts[0].source, 'modules/core/code');
  assert.ok(t.composeFiles.includes('modules/core/desk.yml'));
  const reasoning = runtimePlan(t);
  assert.equal(reasoning.configuration.files.length, 5);
  assert.deepEqual(reasoning.services.find((s) => s.name === 'dispatch').networks.sort(), [
    'edge',
    'metrics',
    'storage',
  ]);
});
test('distinct HTTP surfaces are selectable and old saved choices still resolve', async () => {
  for (const shared of [false, true]) {
    const ts = await planned(surfaceFiles(shared)),
      options = projectChoices(ts);
    assert.deepEqual(options.map((t) => t.composeSelection.service).sort(), ['arrivals', 'bookings']);
    assert.equal(new Set(options.map((t) => t.id)).size, 2);
    const aggregate = ts.find((t) => t.composeAggregate);
    assert.equal(matchChoice(ts, launchChoice({ target: aggregate })), aggregate);
    for (const app of options) {
      assert.equal(app.composition.primary, app.composeSelection.service);
      assert.equal(app.composition.port, 8130);
      assert.equal(app.composition.services.length, shared ? 4 : 2);
      assert.equal(matchChoice(ts, launchChoice({ target: app })), app);
    }
  }
});
test('a shared volume or cross-network dependency keeps both services, and an unattributed background job is preserved', async () => {
  const base = surfaceFiles();
  for (const channel of ['volume', 'depends', 'background']) {
    const files = { ...base };
    let yaml = files['compose.yaml'];
    if (channel === 'volume')
      yaml =
        yaml
          .replace('["./bookings:/site:ro"]', '["./bookings:/site:ro","handoff:/data"]')
          .replace('["./arrivals:/site:ro"]', '["./arrivals:/site:ro","handoff:/data:ro"]') +
        '\nvolumes: {handoff: {}}';
    if (channel === 'depends')
      yaml = yaml.replace(
        'depends_on: [arrivals-records]',
        'depends_on: [arrivals-records, bookings-records]',
      );
    if (channel === 'background')
      yaml = yaml.replace(
        '\nnetworks:\n',
        '\n  worker: {image: "node:24", networks: [other]}\nnetworks:\n  other: {}\n',
      );
    files['compose.yaml'] = yaml;
    const options = projectChoices(await planned(files));
    assert.equal(options.length, 2);
    assert.ok(
      options.every((t) => t.composition.services.length === (channel === 'background' ? 5 : 4)),
      channel,
    );
  }
});
test('invalid effective configuration cannot auto-launch the underlying image', async () => {
  const files = {
    'compose.yaml': 'services:\n  web: {build: .}\n',
    Dockerfile: 'FROM node:24\nEXPOSE 8000',
    'compose.override.yaml': 'services:\n  web: {env_file: ./external.env}\n',
  };
  const options = projectChoices(await planned(files));
  assert.equal(options.length, 1);
  assert.match(options[0].blocked, /env_file/);
  assert.deepEqual(options[0].launchDiagnostic, {
    file: 'compose.override.yaml',
    line: 2,
    service: 'web',
    field: 'env_file',
  });
});
test('private collector placements match an exhaustive independent oracle across 2,401 topologies', () => {
  const names = ['a', 'b', 'c'];
  let count = 0;
  for (let shape = 0; shape < 2401; shape++) {
    let left = shape;
    const sets = Array.from({ length: 4 }, () => {
      const mask = (left % 7) + 1;
      left = Math.floor(left / 7);
      return names.filter((n, i) => mask & (1 << i));
    });
    const services = sets.map((ns, i) => ({
      name: 's' + i,
      networks: ns.map((name) => ({ name, aliases: [] })),
    }));
    const plan = networkLayout(services);
    const all = Array.from({ length: 7 }, (_, i) => names.filter((_, j) => (i + 1) & (1 << j))).filter(
      (candidate) => sets.every((ns) => ns.some((v) => candidate.includes(v))),
    );
    const score = (v) => sets.reduce((sum, ns) => sum + ns.filter((n) => v.includes(n)).length, 0);
    all.sort(
      (a, b) => a.length - b.length || score(a) - score(b) || a.join().localeCompare(b.join(), 'en'),
    );
    assert.deepEqual(plan.collectors, all[0]);
    assert.deepEqual(networkLayout(services.toReversed()).collectors, all[0]);
    for (const [i, svc] of services.entries()) {
      assert.ok(sets[i].includes(plan.routes[svc.name].collector));
      assert.deepEqual(
        plan.routes[svc.name].peers,
        services.filter((s, j) => sets[i].some((n) => sets[j].includes(n))).map((s) => s.name),
      );
    }
    count++;
  }
  assert.equal(count, 2401);
});
test('local defaults, anchored YAML, replacement and clearing use the effective typed declaration', async () => {
  const d = String.fromCharCode(36);
  assert.equal(composeLiteral(d + '{PORT:-' + d + '{DEFAULT:-8123}}'), '8123');
  assert.equal(composeLiteral(d + '{FALLBACK:+ignored}'), '');
  assert.equal(composeLiteral(d + d + 'PORT'), d + 'PORT');
  assert.throws(() => composeLiteral(d + '{PORT:?private reason}'), /PORT/);
  const socket = expandPort(composePort('[::1]:18001-18003:8101-8103/tcp'));
  assert.deepEqual(
    socket.map((p) => [p.target, p.published]),
    [
      [8101, 18001],
      [8102, 18002],
      [8103, 18003],
    ],
  );
  const base =
    'x-base: &common {image: "node:24", environment: {KEEP: yes, CLEAR: old}}\nservices:\n  web: {<<: *common, ports: ["' +
    d +
    '{PUBLIC:-17120}:8120"], command: [node, old.mjs]}\n';
  const files = {
    'compose.yaml': base,
    'compose.override.yml':
      'services:\n  web:\n    environment: {CLEAR: !reset null}\n    command: !override [node, new.mjs]\n    ports: !override [{target: 8121, published: "17121", app_protocol: http}]\n',
  };
  const [t] = projectChoices(await planned(files)),
    s = t.composition.services[0];
  assert.deepEqual(s.env, { KEEP: 'yes' });
  assert.deepEqual(s.command, ['node', 'new.mjs']);
  assert.equal(t.port, 8121);
  assert.equal(s.published[0].source, 'compose.override.yml');
});
test('cycles, ambiguous resources, uncaptured paths and excessive expansion are diagnosed before launch', async () => {
  const config = async (files) =>
    loadCompose(
      'compose.yaml',
      new Map(Object.entries(files).map(([name, s]) => [name, { size: Buffer.byteLength(s) }])),
      async (name) => {
        assert.ok(Object.hasOwn(files, name));
        return files[name];
      },
    );
  await assert.rejects(
    config({ 'compose.yaml': 'include: [leaf.yml]', 'leaf.yml': 'include: [compose.yaml]' }),
    /cycle.*compose.yaml.*leaf.yml/s,
  );
  await assert.rejects(config({ 'compose.yaml': 'include: [../elsewhere.yml]' }), /leaves/);
  await assert.rejects(
    config({ 'compose.yaml': 'include: [https://example.invalid/config.yml]' }),
    /inside|local/,
  );
  await assert.rejects(
    config({ 'compose.yaml': 'include: [{path: leaf.yml, env_file: local.env}]' }),
    /local/,
  );
  await assert.rejects(config({ 'compose.yaml': 'services: {a: !unrecognized {image: x}}' }), /tag/);
  const deep = { 'compose.yaml': 'include: [1.yml]' };
  for (let i = 1; i < 15; i++) deep[i + '.yml'] = 'include: [' + (i + 1) + '.yml]';
  await assert.rejects(config(deep), /depth/);
  assert.throws(
    () =>
      composePlan(
        'services: {one: {image: demo, networks: {public: {}}}}\nnetworks: {public: {external: true}}',
        '',
        new Map(),
      ),
    /outside the private sandbox/,
  );
});

test('dormant profile declarations do not consume the default launch budget or resolve host settings', () => {
  const d = String.fromCharCode(36),
    services = { web: { image: 'node:24', ports: ['18140:8140'] } };
  for (let i = 0; i < 20; i++)
    services['helper' + i] = {
      image: 'helper',
      profiles: ['manual'],
      ports: [d + '{HELPER_PORT}:8200'],
    };
  assert.deepEqual(composePlan(JSON.stringify({ services }), '', new Map()).serviceNames, ['web']);
});
test('a saved service tracks its endpoint when other application surfaces come and go', async () => {
  const files = surfaceFiles(),
    many = await planned(files),
    choice = launchChoice({
      target: projectChoices(many).find((t) => t.composeSelection.service === 'bookings'),
    });
  const single = {
    ...files,
    'compose.yaml': files['compose.yaml'].replace(
      'published: "18131", app_protocol: http',
      'published: "18131"',
    ),
  };
  const one = await planned(single);
  assert.equal(projectChoices(one).length, 1);
  assert.equal(matchChoice(one, choice)?.composition.primary, 'bookings');
  const changed = await planned({
    ...single,
    'compose.yaml': single['compose.yaml'].replace('target: 8130', 'target: 8140'),
  });
  assert.equal(matchChoice(changed, choice), null);
});

test('a browser call across two published surfaces retains its backend despite separate Docker networks', async () => {
  const files = surfaceFiles();
  for (const name of ['bookings', 'arrivals']) {
    files['compose.yaml'] = files['compose.yaml'].replace(
      '    volumes: ["./' + name + ':/site:ro"]',
      '    build: ./' + name + '\n    volumes: ["./' + name + ':/site:ro"]',
    );
    files[name + '/Dockerfile'] = 'FROM node:24\nEXPOSE 8130';
    files[name + '/index.html'] =
      '<title>' +
      name +
      '</title>' +
      (name === 'bookings' ? '<script>fetch("http://localhost:18131/state")</script>' : '');
  }
  const options = projectChoices(await planned(files));
  assert.equal(options.length, 2);
  const app = options.find((t) => t.composeSelection.service === 'bookings');
  assert.equal(app.composition.services.length, 4);
  assert.equal(app.companion.id, app.id);
  assert.equal(app.companion.service, 'arrivals');
});
test('the later keyed mount has its own options and inherited declarations point to the anchor line', async () => {
  const files = {
    'compose.yaml':
      'x-settings: &settings\n  image: "node:24"\nservices:\n  web:\n    <<: *settings\n    volumes: [{type: bind, source: ./first, target: /srv, read_only: true}]\n',
    'compose.override.yml':
      'services:\n  web:\n    volumes: [{type: bind, source: ./second, target: /srv}]\n',
    'first/n': '1',
    'second/n': '2',
  };
  const [app] = projectChoices(await planned(files));
  assert.equal(app.composition.services[0].mounts[0].readOnly, false);
  assert.deepEqual(app.composition.services[0].fieldSources.image, { file: 'compose.yaml', line: 2 });
});
