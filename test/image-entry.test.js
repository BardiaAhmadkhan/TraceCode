import { stoppedServiceMessage } from '../lib/reasoning/service-readiness.js';
import { ImageProject } from '../lib/studio/image-project.js';
import { serverFromImageConfig } from '../lib/studio/dockerfile.js';
import { ProjectVersions } from '../lib/coding/versions.js';
import { planProject } from '../lib/studio/planner.js';
import { Studio } from '../lib/studio/manager.js';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import { request } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { buildIgnore, buildInputs, buildRuleId } from '../lib/studio/build-controls.js';
import { buildProjectImage } from '../lib/studio/build-input.js';
import { parseDockerfile, interpretDockerfile, fileServer } from '../lib/studio/dockerfile.js';
import { imageRecipeIndex } from '../lib/studio/image-source.js';
import { snapshotProject } from '../lib/studio/snapshot.js';
import { startPreview } from '../lib/studio/preview.js';
import { compare, siblingFiles } from './image-entry-cases.mjs';
import { withFiles } from './compose-workspace-cases.mjs';

test('folder opening selects the authored edition, service slice and document across the image fixture corpus', async () => {
  const v = await compare(fileURLToPath(new URL('..', import.meta.url)));
  assert.deepEqual(
    v.cases.filter((r) => !r.passed),
    [],
  );
});
const evaluate = (lines, args = {}, name) =>
  interpretDockerfile(parseDockerfile(lines.join('\n')), args, name);
test('stage selection follows scoped build arguments, heredoc boundaries and reachable copy and mount dependencies', () => {
  const lines = [
    '# syntax=docker/dockerfile:1',
    'ARG BASE=python:3.12',
    'FROM node:24 AS bundle',
    'EXPOSE 9911',
    'FROM $BASE AS site',
    'ARG PORT=8117',
    'ENV PORT=$PORT',
    'EXPOSE $PORT/tcp 4318 5000/udp',
    'RUN <<-EOF',
    '\tFROM node:22 AS decoy',
    '\tEXPOSE 8833',
    '\tEOF',
    'FROM site AS without',
    'CMD ["python","-m","http.server","8117","--directory","/srv"]',
    'FROM site AS copied',
    'COPY --from=bundle /out /srv/',
    'FROM site AS mounted',
    'RUN --mount=type=bind,from=bundle,target=/sdk echo checked',
  ];
  const r = evaluate(lines, { BASE: 'python:3.10', PORT: '8228' }, 'without');
  assert.equal(r.stage.image, 'python:3.10');
  assert.deepEqual([...r.stage.ports.values()], [{ port: 8228, line: 8 }]);
  assert.equal(r.anyNode, false);
  assert.equal(evaluate(lines, {}, 'copied').anyNode, true);
  assert.equal(evaluate(lines, {}, 'mounted').anyNode, true);
  assert.equal(evaluate(lines, {}, 'missing').missingTarget, true);
  assert.deepEqual([...evaluate(['ARG P=8810', 'FROM python:3', 'EXPOSE $P']).stage.ports.keys()], []);
  assert.equal(
    fileServer(
      evaluate(['FROM python:3', 'ENV P=8988', 'CMD ["python","-m","http.server","$P"]']).stage,
    ),
    null,
  );
  assert.equal(
    fileServer(evaluate(['FROM company/custom', 'CMD ["python","-m","http.server","8890"]']).stage),
    null,
  );
  assert.equal(
    fileServer(
      evaluate(['FROM python:3', 'ENV P=8988', 'CMD exec python -m http.server "$P" --directory /srv'])
        .stage,
    ).port,
    8988,
  );
  assert.equal(
    fileServer(evaluate(['FROM python:3', 'CMD python -m http.server 8988 && echo later']).stage),
    null,
  );
  const custom = evaluate([
    '# syntax=local/custom',
    'FROM scratch',
    'EXPOSE 8120',
    'CMD ["python","-m","http.server","8000"]',
  ]);
  assert.deepEqual([...custom.stage.ports.keys()], [8120]);
  assert.equal(fileServer(custom.stage), null);
  const inherited = evaluate([
    'FROM scratch AS a',
    'ENTRYPOINT ["python","-m","http.server"]',
    'CMD ["8082"]',
    'FROM a AS b',
    'ENTRYPOINT ["busybox","httpd","-f","-p","8989"]',
  ]);
  assert.equal(fileServer(inherited.stage).port, 8989);
});
test('ordered Docker ignore decisions are conservative for unfamiliar patterns, including later exceptions', () => {
  const loose = buildIgnore(
    '\uFEFF# comment\n/build/\n!build/keep/**\n**/*.log\n!**/kept.log\nrecords/**\n',
  );
  for (const p of ['build/drop.dat', 'a/b/file.log', 'file.log', 'records/x/y'])
    assert.equal(loose(p), true, p);
  for (const p of ['keep/build/drop.dat', 'build/keep/x', 'records', 'kept.log', 'a/b/kept.log'])
    assert.equal(loose(p), false, p);
  const partial = buildIgnore('*.txt\n!special[0-9].txt\nmanual.txt\n');
  assert.equal(partial('draft.txt'), null);
  assert.equal(partial('manual.txt'), true);
  assert.equal(buildIgnore('*.js')('src/file.js'), false);
  assert.equal(buildIgnore('**/*.js')('src/a/.file.js'), true);
  assert.equal(buildIgnore('records/**')('records'), false);
  assert.deepEqual(
    buildInputs(
      new Map([
        ['site/.dockerignore', {}],
        ['spec/Build.dockerignore', {}],
      ]),
      { context: 'site', dockerfile: 'spec/Build' },
    ),
    {
      external: true,
      relative: '../spec/Build',
      ignore: 'spec/Build.dockerignore',
      recipe: 'recipe/Build',
    },
  );
});
test('backward document attribution agrees with independently materialized stage files', async () => {
  // Construct the expected files forward. The production implementation answers a
  // document query backwards, without materializing every file of every stage.
  const sets = [
    { 'index.html': 'red/index.html', 'info.txt': 'red/info.txt' },
    { 'index.html': 'blue/index.html' },
    { 'info.txt': 'trim/info.txt' },
  ];
  const roots = ['red', 'blue', 'trim'];
  let total = 0;
  for (let mask = 0; mask < 729; mask++) {
    let n = mask;
    const pick = () => {
      const v = n % 3;
      n = Math.floor(n / 3);
      return v;
    };
    const [a, b, c, d, e, f] = [pick(), pick(), pick(), pick(), pick(), pick()];
    const src = { Dockerfile: '' };
    for (const group of sets) for (const fname of Object.values(group)) src[fname] = fname;
    let recipe = [
      'FROM scratch AS stock',
      'COPY ' + roots[a] + '/ /stock/',
      'COPY ' + roots[b] + '/ /stock/',
      'FROM scratch AS box',
      'COPY --from=0 /stock/ /shelf/',
      'COPY ' + roots[c] + '/ /shelf/',
    ];
    let expected = { ...sets[a], ...sets[b], ...sets[c] };
    if (d === 0) recipe.push('FROM box AS final', 'WORKDIR /shelf');
    else {
      recipe.push(
        'FROM scratch AS final',
        'WORKDIR /shelf',
        'COPY ' + roots[d] + '/ /shelf/',
        'COPY --from=box /shelf/ /shelf/',
      );
      expected = { ...sets[d], ...expected };
    }
    recipe.push(
      'COPY ' + roots[e] + '/ ./',
      'COPY ' + roots[f] + '/ ./',
      'CMD ["python","-m","http.server","8171","--directory","/shelf"]',
    );
    expected = { ...expected, ...sets[e], ...sets[f] };
    src.Dockerfile = recipe.join('\n');
    const files = new Map(Object.entries(src).map(([k, v]) => [k, { size: v.length }]));
    const facts = await imageRecipeIndex(
      { files },
      async (k) => src[k],
    )({ context: '', dockerfile: 'Dockerfile' });
    assert.equal(facts.surface?.source, expected['index.html'], 'layout ' + mask);
    total++;
  }
  assert.equal(total, 729);
});
test('unknown writes, sparse overlays, nested mounts and ignored files cannot falsely identify the running document', async () => {
  async function read(source, extra = {}, options = {}) {
    const src = { Dockerfile: source, 'a/index.html': 'A', 'b/index.html': 'B', ...extra };
    return (
      await imageRecipeIndex(
        { files: new Map(Object.entries(src).map(([k, v]) => [k, { size: v.length }])) },
        async (f) => src[f],
      )({ dockerfile: 'Dockerfile', context: '', ...options })
    ).surface;
  }
  const start = 'FROM scratch AS a\nWORKDIR /srv\nCOPY a/ /srv/\n',
    cmd = '\nCMD ["python","-m","http.server","8211","--directory","/srv"]';
  assert.equal((await read(start + 'RUN echo generated > index.html' + cmd)).source, undefined);
  assert.equal(
    (await read(start + 'RUN echo generated > index.html\nCOPY b/ /srv/' + cmd)).source,
    'b/index.html',
  );
  assert.equal((await read(start + 'COPY --from=remote /content/ /srv/' + cmd)).source, undefined);
  assert.equal(
    (await read(start + 'COPY b/ /srv/' + cmd, { '.dockerignore': 'b/index.html\n' })).source,
    'a/index.html',
  );
  assert.equal(
    (
      await read(
        start + cmd,
        {},
        { mounts: [{ source: 'b', target: '/srv', projection: 'directory', readOnly: true }] },
      )
    ).source,
    'b/index.html',
  );
  assert.equal(
    (
      await read(
        start + cmd,
        {},
        {
          mounts: [
            { source: 'var', target: '/srv' },
            { source: 'b/index.html', target: '/srv/index.html', projection: 'file' },
          ],
        },
      )
    ).source,
    'b/index.html',
  );
  assert.equal(
    (await read(start + cmd, {}, { mounts: [{ source: 'opaque', target: '/srv' }] })).source,
    undefined,
  );
  assert.equal((await read(start + 'COPY --from=0 /srv/ /srv/' + cmd)).source, undefined);
});
test('native build client stages only verified inputs, releases its workspace on failure and preserves directory structure', async (t) => {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'tracecode-client-protocol-'));
  t.after(() => fs.rm(temp, { recursive: true, force: true }));
  const exe = path.join(temp, 'client.mjs'),
    receipt = path.join(temp, 'seen.json');
  await fs.writeFile(
    exe,
    [
      "import fs from 'node:fs/promises';import path from 'node:path';const [out,mode,...args]=process.argv.slice(2);",
      "const f=args[args.indexOf('-f')+1],ctx=args.at(-1);const files=(await fs.readdir(ctx,{recursive:true})).map(x=>x.split(path.sep).join('/')).sort();",
      "await fs.writeFile(out,JSON.stringify({args,ctx,files,recipe:await fs.readFile(f,'utf8'),rules:await fs.readFile(f+'.dockerignore','utf8')}));if(mode==='error')process.exitCode=3;",
      "if(mode==='wait')setInterval(()=>{},1000);",
    ].join('\n'),
  );
  const files = siblingFiles();
  files['deployment/Station.dockerfile.dockerignore'] += 'bulk/**\n';
  for (let i = 0; i < 16; i++) files['site/bulk/shelf/' + i] = 'x'.repeat(65536);
  await withFiles(files, async (root) => {
    const snap = await snapshotProject(root),
      service = { context: 'site', dockerfile: 'deployment/Station.dockerfile', name: 'viewer' };
    try {
      for (const mode of ['ok', 'error', 'wait']) {
        await fs.rm(receipt, { force: true });
        const controller = new AbortController(),
          provider = { key: 'docker', program: process.execPath, prefix: [exe, receipt, mode] };
        const job = buildProjectImage(provider, snap, service, ['build'], false, {
          signal: controller.signal,
          log: () => {},
        });
        if (mode === 'ok') {
          const r = await job;
          assert.equal(r.excludedFiles, 17);
          assert.ok(r.excludedBytes >= 1024 * 1024);
        } else if (mode === 'error') await assert.rejects(job);
        else {
          const finished = assert.rejects(job);
          const stop = Date.now() + 10000;
          try {
            while (
              Date.now() < stop &&
              !(await fs.stat(receipt).then(
                () => true,
                () => false,
              ))
            )
              await new Promise((r) => setTimeout(r, 15));
          } finally {
            controller.abort();
          }
          await finished;
        }
        const seen = JSON.parse(await fs.readFile(receipt));
        assert.equal(seen.recipe, files[service.dockerfile]);
        assert.equal(seen.rules, files['deployment/Station.dockerfile.dockerignore']);
        assert.deepEqual(seen.files, [
          '.dockerignore',
          'allowed.txt',
          'bulk',
          'bulk/shelf',
          'index.html',
        ]);
        assert.equal(
          await fs.stat(seen.ctx).then(
            () => true,
            () => false,
          ),
          false,
        );
      }
      await fs.writeFile(path.join(snap.root, 'site', 'allowed.txt'), 'modified');
      await assert.rejects(
        buildProjectImage(
          { key: 'docker', program: process.execPath, prefix: [exe, receipt, 'ok'] },
          snap,
          service,
          ['build'],
          false,
          { signal: new AbortController().signal },
        ),
        /no longer matches/,
      );
    } finally {
      await snap.close();
    }
  });
});
test('visual source attribution needs both the selected build evidence and an exact HTTP content match', async () => {
  const filename = 'editions/green/index.html',
    html = '<h1>One</h1>';
  let content = html;
  const target = {
    adapter: 'image-project',
    composition: {
      primary: 'desk',
      port: 8500,
      services: [
        { name: 'desk', imageSurface: { port: 8500, source: filename, document: 'index.html' } },
      ],
    },
  };
  const session = {
    target,
    signal: new AbortController().signal,
    snapshot: {
      files: new Map([
        [filename, { size: html.length, hash: createHash('sha256').update(html).digest('hex') }],
      ]),
    },
    runner: {
      bridge: {
        request: async () => ({
          status: 200,
          headers: { 'content-type': 'text/html' },
          body: Buffer.from(content),
        }),
      },
    },
  };
  const server = await startPreview(session, 'http://127.0.0.1:48215');
  const addr = new URL(server.origin);
  async function get(route) {
    return new Promise((resolve, reject) => {
      const q = request(
        { hostname: '127.0.0.1', port: addr.port, path: route, headers: { host: addr.host } },
        (r) => {
          const chunks = [];
          r.on('data', (c) => chunks.push(c));
          r.on('end', () => resolve(Buffer.concat(chunks).toString()));
        },
      );
      q.on('error', reject);
      q.end();
    });
  }
  try {
    assert.ok((await get('/')).includes('data-tracecode-file="' + filename + '"'));
    assert.equal(session.verifiedPage.file, filename);
    assert.ok(!(await get('/another')).includes('data-tracecode-file='));
    content = '<h1>Two</h1>';
    assert.ok(!(await get('/index.html')).includes('data-tracecode-file='));
    assert.equal(session.verifiedPage, undefined);
  } finally {
    await server.close();
  }
});

test('withheld build rules fail closed for live and saved projects without storing their names or contents', async (t) => {
  const state = await fs.mkdtemp(path.join(os.tmpdir(), 'tracecode-image-history-'));
  t.after(() => fs.rm(state, { recursive: true, force: true }));
  await withFiles(
    { ...siblingFiles(), '.tracecodeignore': 'deployment/Station.dockerfile.dockerignore\n' },
    async (root) => {
      const capture = await snapshotProject(root);
      const rules = capture.unavailableBuildRules;
      const pathOfRule = 'deployment/Station.dockerfile.dockerignore';
      const key = buildRuleId(pathOfRule);
      assert.deepEqual([...rules], [key]);
      assert.equal(capture.files.has(pathOfRule), false);
      const versions = new ProjectVersions({ snapshot: capture }, state, 'http://127.0.0.1');
      const historical = new Studio('http://127.0.0.1:40122');
      try {
        assert.match(
          (await planProject(capture)).find((t) => t.entry === 'compose.yaml').blocked,
          /ignore file.*excluded/,
        );
        const saved = path.join(state, 'restored');
        const receipt = await versions.work('restore', { version: 1, root: saved });
        assert.deepEqual(receipt.unavailableBuildRules, [key]);
        await assert.rejects(fs.access(path.join(saved, pathOfRule)));
        await historical.open(saved, undefined, {
          historical: true,
          unavailableBuildRules: receipt.unavailableBuildRules,
        });
        assert.match(
          historical.current.targets.find((t) => t.entry === 'compose.yaml').blocked,
          /ignore file.*excluded/,
        );
      } finally {
        await historical.close();
        await versions.close();
        await capture.close();
      }
      await fs.writeFile(path.join(root, '.tracecodeignore'), 'site/.dockerignore\n');
      const fresh = await snapshotProject(root);
      try {
        assert.equal(
          (await planProject(fresh)).find((t) => t.entry === 'compose.yaml').blocked,
          undefined,
        );
      } finally {
        await fresh.close();
      }
    },
  );
});
test('new privacy settings withhold a previously saved rule from a historical sandbox', async (t) => {
  const state = await fs.mkdtemp(path.join(os.tmpdir(), 'tracecode-image-history-'));
  t.after(() => fs.rm(state, { recursive: true, force: true }));
  await withFiles(siblingFiles(), async (root) => {
    const capture = await snapshotProject(root),
      store = new ProjectVersions({ snapshot: capture }, state, 'http://127.0.0.1');
    try {
      const open = await store.work('restore', { version: 1, root: path.join(state, 'first') });
      assert.equal(open.unavailableBuildRules, undefined);
      const rule = 'deployment/Station.dockerfile.dockerignore';
      await fs.writeFile(path.join(root, '.tracecodeignore'), rule + '\n');
      const changed = await store.work('restore', { version: 1, root: path.join(state, 'second') });
      assert.deepEqual(changed.unavailableBuildRules, [buildRuleId(rule)]);
    } finally {
      await store.close();
      await capture.close();
    }
  });
});

test('built image evidence recognizes only an explicit HTTP invocation, and a failed check preserves a running console', async () => {
  const config = {
    WorkingDir: '/srv',
    Env: ['PORT=8250'],
    Cmd: ['/bin/sh', '-c', 'exec python -m http.server "$PORT" -d .'],
    ExposedPorts: { '8999/tcp': {} },
  };
  const server = serverFromImageConfig(config, {});
  assert.deepEqual([server.port, server.root], [8250, '/srv']);
  assert.equal(
    serverFromImageConfig({ ExposedPorts: { '8000/tcp': {} }, Cmd: ['node', 'task.js'] }, {}),
    null,
  );
  assert.equal(serverFromImageConfig({ ...config, Entrypoint: ['unrecognized-launcher'] }, {}), null);
  const session = {
    status: 'running',
    signal: new AbortController().signal,
    log: () => {},
    showObservedPreview: () => {
      throw Error('Unverified response');
    },
  };
  const run = new ImageProject({}, null, {}, session);
  run.helper = 'cached';
  run.observeAbort = new AbortController();
  run.privateBridge = async () => {
    throw Error('No HTTP response');
  };
  await run.observeWeb({ name: 'worker' }, server);
  assert.equal(session.status, 'running');
  assert.equal(run.bridge, undefined);
  const arrived = Promise.withResolvers();
  run.privateBridge = async (_name, _port, _primary, signal) =>
    new Promise((_, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      arrived.resolve();
    });
  const pending = run.observeWeb({ name: 'worker' }, server);
  await arrived.promise;
  run.observeAbort.abort();
  await pending;
  assert.equal(session.status, 'running');
  assert.equal(run.bridge, undefined);
});

test('launch diagnostics distinguish observed process failures and keep raw process output private', () => {
  const state = { Status: 'exited', ExitCode: 127 };
  const missing = stoppedServiceMessage(
    'portal',
    8104,
    state,
    'sensitive-fixture-detail: applet not found',
  );
  assert.match(missing, /portal stopped.*127.*8104.*applet/);
  assert.ok(!missing.includes('sensitive-fixture-detail'));
  assert.match(
    stoppedServiceMessage('worker', null, { ...state, OOMKilled: true }, ''),
    /memory limit/,
  );
  assert.match(stoppedServiceMessage('job', null, { Status: 'exited', ExitCode: 0 }, ''), /finished/);
  assert.match(
    stoppedServiceMessage('web', null, { Status: 'created' }, 'exec format error'),
    /incompatible/,
  );
  assert.equal(
    stoppedServiceMessage('web', 8123, { Status: 'running' }, 'module not found'),
    undefined,
  );
});
