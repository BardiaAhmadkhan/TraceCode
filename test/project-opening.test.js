import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import { get } from 'node:http';
import path from 'node:path';
import { Studio } from '../lib/studio/manager.js';
import { snapshotProject } from '../lib/studio/snapshot.js';
import { planProject, projectChoices } from '../lib/studio/planner.js';
import { builtProgram } from '../lib/studio/build-entries.js';
import { engineUnavailable } from '../lib/studio/engine.js';
import { launchChoice, matchChoice } from '../lib/studio/project-library.js';

async function project(t, files) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'tracecode-first-open-'));
  t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 5 }));
  for (const [file, data] of Object.entries(files)) {
    const full = path.join(root, file);
    await fs.mkdir(path.dirname(full), { recursive: true });
    await fs.writeFile(full, data);
    // Keep build ordering deterministic on filesystems with coarse timestamp resolution.
    const stamp = file.split('/').includes('dist') ? 1700000100 : 1700000000;
    await fs.utimes(full, stamp, stamp);
  }
  return root;
}
async function planned(t, files) {
  const root = await project(t, files),
    snapshot = await snapshotProject(root);
  t.after(() => snapshot.close());
  const targets = await planProject(snapshot);
  return { root, targets, choices: projectChoices(targets) };
}
const pkg = JSON.stringify({
  name: 'counter-client',
  scripts: { dev: 'vite' },
  devDependencies: { vite: '4.5.0' },
});
const files = {
  'delivery/client/package.json': pkg,
  'delivery/client/index.html':
    '<title>Counter source</title><script type="module" src="/src/main.jsx"></script>',
  'delivery/client/src/main.jsx': 'import React from "react";',
  'delivery/client/dist/index.html':
    '<title>Counter</title><script type="module" src="/assets/main.js"></script><link rel="stylesheet" href="/styles.css">',
  'delivery/client/dist/assets/main.js': "import './chunk.js'; document.body.dataset.ready = 'yes';",
  'delivery/client/dist/assets/chunk.js': 'export const ready=true;',
  'delivery/client/dist/styles.css': 'body {color: green}',
  'delivery/client/backend/requirements.txt': 'fastapi==0.118.0\nuvicorn==0.37.0',
  'delivery/client/backend/app/main.py': 'from fastapi import FastAPI\napp=FastAPI()\n',
  'delivery/client/backend/Dockerfile': 'FROM python:3.11-slim\nEXPOSE 8000',
  'delivery/client/backend/data/schema.sql': 'create table items (id int);',
};
test('independent HTML applications survive shared pages, cycles, hidden review files and arbitrary filenames', async (t) => {
  const p = await planned(t, {
    'orders.htm':
      '<title>Orders &amp; returns</title><a href="details.html?x=1">Details</a><a href="common/help.html">Help</a>',
    'details.html': '<a href="orders.htm">Back</a>',
    'reports/index.html': '<title>Reports</title><a href="../common/help.html">Help</a>',
    'common/help.html': '<title>Help</title>',
    'agenda.html': '<title>Agenda</title><a href="common/help.html">Help</a>',
    '.audit/captures/rejected.html': '<title>Old</title>',
    '.audit/theme.css': 'body{}',
  });
  assert.deepEqual(p.choices.map((x) => x.entry).sort(), [
    'agenda.html',
    'orders.htm',
    'reports/index.html',
  ]);
  assert.ok(p.targets.every((x) => !x.entry.startsWith('.audit/')));
});
test('an ordinary landing page owns linked routes while an unrelated nested application stays independent', async (t) => {
  const p = await planned(t, {
    'index.html': '<a href="./help/">Help</a>',
    'help/index.html': '<a href="/">Home</a>',
    'apps/warehouse/main.go': 'package main\nfunc main(){println("warehouse")}',
    'apps/orders/desk/index.html': '<title>Order desk</title>',
  });
  assert.deepEqual(p.choices.map((x) => x.entry).sort(), [
    'apps/orders/desk/index.html',
    'apps/warehouse/main.go',
    'index.html',
  ]);
});
const documentWith = (title, ...links) =>
  '<!doctype html><title>' +
  title +
  '</title><h1>' +
  title +
  '</h1>' +
  links.map((link) => '<a href="' + link + '">Continue</a>').join('');

test('a site home survives return links, auxiliary pages and independent applications', async (t) => {
  const layouts = [
    [
      'backlinks',
      {
        'index.html': documentWith('Welcome'),
        '404.html': documentWith('Missing', '/#contact', '/'),
        'print.htm': documentWith('Printable', './index.html?return=1'),
        'receipts/final.html': documentWith('Receipt', '../print.htm'),
      },
      ['index.html'],
    ],
    [
      'unlinked HTTP error templates',
      {
        'index.htm': documentWith('Entry'),
        '403.html': documentWith('Restricted'),
        '500/index.html': documentWith('Temporary problem'),
        '404-guide.html': documentWith('A separate teaching tool'),
      },
      ['404-guide.html', 'index.htm'],
    ],
    [
      'rootless custom entries',
      {
        'dispatch.htm': documentWith('Dispatch'),
        'radar.html': documentWith('Radar'),
        '503.htm': documentWith('Down', 'radar.html', 'dispatch.htm'),
      },
      ['dispatch.htm', 'radar.html'],
    ],
    [
      'error templates in a named application',
      {
        'game.html': documentWith('Puzzle'),
        'errors/500.htm': documentWith('Outage'),
      },
      ['game.html'],
    ],
    [
      'web service with an auxiliary HTTP status page',
      {
        'backend/requirements.txt': 'fastapi==0.118.0\nuvicorn==0.37.0',
        'backend/main.py': 'from fastapi import FastAPI\napp=FastAPI()',
        'backend/errors/404.html': documentWith('Missing'),
      },
      ['backend/requirements.txt'],
    ],
    [
      'standalone error example',
      { 'examples/404.html': documentWith('Independent') },
      ['examples/404.html'],
    ],
    [
      'separate project in another folder',
      {
        'museum/404.html': documentWith('Error as an exhibit'),
        'bakery/index.html': documentWith('Bakery'),
      },
      ['bakery/index.html', 'museum/404.html'],
    ],
    [
      'nested routes and independent sibling applications',
      {
        'portal/index.html': documentWith('Portal', 'guide/?from=home'),
        'portal/guide/index.html': documentWith('Guide', '/'),
        'portal/guide/gone.html': documentWith('Guide appendix', '/'),
        'portal/404.html': documentWith('Portal missing', '/'),
        'studio/index.htm': documentWith('Studio'),
        'studio/410.html': documentWith('Retired', 'index.htm'),
      },
      ['portal/index.html', 'studio/index.htm'],
    ],
    [
      'independent named tool beside a website',
      {
        'index.html': documentWith('Website'),
        'timetable.htm': documentWith('Timetable'),
        'offline.html': documentWith('Reference', './index.html'),
      },
      ['index.html', 'timetable.htm'],
    ],
    [
      'two directory indexes',
      {
        'index.htm': documentWith('Alternate home'),
        'index.html': documentWith('Default home'),
        'about.html': documentWith('About', '/'),
      },
      ['index.html'],
    ],
    [
      'case-preserving directory routes',
      {
        'site/INDEX.HTM': documentWith('Site', 'A%20B/?tab=2'),
        'site/A B/Index.HTML': documentWith('Nested page'),
        'site/return.html': documentWith('Return', './'),
      },
      ['site/INDEX.HTM'],
    ],
    [
      'an existing file shadows the clean URL of a different HTML document',
      {
        'index.html': documentWith('Site', '/atlas'),
        atlas: 'Map data',
        'atlas.html': documentWith('Independent atlas'),
      },
      ['atlas.html', 'index.html'],
    ],
    [
      'a trailing slash cannot identify a same-named flat page',
      {
        'index.html': documentWith('Site', '/atlas/'),
        'atlas.html': documentWith('Independent'),
      },
      ['atlas.html', 'index.html'],
    ],
  ];
  for (const [label, inventory, wanted] of layouts) {
    await t.test(label, async (t) => {
      const { choices } = await planned(t, inventory);
      assert.deepEqual(choices.map((item) => item.entry).sort(), wanted.toSorted());
    });
  }
});

test('decorative canvases and article text do not relabel websites or break saved HTML identities', async (t) => {
  const pages = {
    'institute/index.html':
      '<main><canvas aria-hidden="TRUE"></canvas><p>Godot, UnityLoader and a .wasm file</p></main>',
    'exhibit/index.html': '<div aria-hidden="true"><section><canvas></canvas></section></div>',
    'film/index.html': '<canvas role="presentation"></canvas>',
    'museum/index.html': '<canvas role="none"></canvas><canvas aria-label="Playable map"></canvas>',
    'arcade/index.html': '<canvas aria-label="Orbit"></canvas>',
    'export/index.html': '<script>const GODOT_CONFIG={};</script>',
    'player/index.html': '<script src="Build/UnityLoader.js"></script>',
    'dynamic/index.html': '<script>createUnityInstance(document.body, config);</script>',
  };
  const { choices } = await planned(t, pages);
  assert.equal(choices.length, Object.keys(pages).length);
  for (const target of choices) {
    const website = ['institute', 'exhibit', 'film'].includes(target.dir);
    assert.equal(target.view, website ? 'web' : 'game', target.entry);
    const older = {
      id: 'previous-release-id',
      entry: target.entry,
      kind: website ? 'Browser game' : 'Static website',
    };
    assert.equal(matchChoice(choices, older)?.id, target.id);
    assert.equal(matchChoice(choices, { ...older, entry: 'missing.html' }), null);
  }
});

test('a legacy automatic return-page choice heals on reopen while explicit document previews remain navigable', async (t) => {
  const root = await project(t, {
      'index.html': documentWith('Directory home', 'Guide/'),
      '404.html': documentWith('Missing', '/'),
      'section/printed copy.html': documentWith('Paper copy', '/#start'),
      'Guide/INDEX.HTM': documentWith('Guide'),
    }),
    historyDir = await project(t, {});
  const studio = new Studio('http://127.0.0.1:4163', { historyDir });
  try {
    await studio.open(root);
    const notice = studio.current.targets.find((item) => item.entry === '404.html');
    const legacy = launchChoice({ target: notice });
    studio.library.remember(studio.current.snapshot.origin, legacy);
    await studio.open(root);
    assert.equal(studio.current.run?.target.entry, 'index.html');
    await studio.current.run.job;
    assert.equal(studio.library.list().length, 1);
    assert.equal(studio.library.get(studio.library.list()[0].id).choice.entry, 'index.html');
    const read = async (p) => (await readPreview(studio.state().run.preview, p)).text();
    assert.match(await read('/'), /<title>Directory home<\/title>/);
    assert.match(await read('/404.html'), /<title>Missing<\/title>/);
    assert.match(await read('/Guide/'), /<title>Guide<\/title>/);
    for (const [file, title] of [
      ['404.html', 'Missing'],
      ['section/printed copy.html', 'Paper copy'],
    ]) {
      const target = studio.current.targets.find((item) => item.entry === file);
      await studio.open(root, undefined, { historical: true, choice: launchChoice({ target }) });
      await studio.current.run.job;
      const state = studio.state().run;
      const url = new URL(state.previewEntry ?? state.preview);
      assert.equal(url.origin, state.preview);
      assert.equal(decodeURIComponent(url.pathname), '/' + file);
      assert.ok((await read(url.pathname)).includes('<title>' + title + '</title>'));
      assert.match(await read('/'), /<title>Directory home<\/title>/);
    }
    await studio.launch(studio.current.id, notice.id);
    await studio.current.run.job;
    await studio.open(root);
    await studio.current.run.job;
    assert.equal(studio.current.run.target.entry, '404.html');
    assert.equal(new URL(studio.state().run.previewEntry).pathname, '/404.html');
    assert.match(await read('/'), /<title>Directory home<\/title>/);
  } finally {
    await studio.close();
  }
});

test('application discovery distinguishes independent datasets and mixed-language sibling apps from owned database files', async (t) => {
  const p = await planned(t, {
    'portal/home.htm': '<title>Portal</title>',
    'portal/data/db.sql': 'create table x(i int);',
    'inventory/schema.sql': 'create table x(i int);',
    'packages/reports/main.cpp': 'int main(){return 0;}',
    'archive/tools/sample/index.html': 'Demo',
  });
  assert.deepEqual(p.choices.map((x) => x.entry).sort(), [
    'inventory/schema.sql',
    'packages/reports/main.cpp',
    'portal/home.htm',
  ]);
});
test('nested manifests, implementation alternatives and built copies resolve to the owning frontend', async (t) => {
  const p = await planned(t, files);
  assert.deepEqual(
    p.choices.map((x) => x.entry),
    ['delivery/client/package.json'],
  );
  assert.equal(p.choices[0].browserBuild.entry, 'delivery/client/dist/index.html');
  assert.match(p.choices[0].browserBuild.receipt, /^[a-f0-9]{64}$/);
  assert.ok(p.targets.some((x) => x.kind === 'Container image'));
  const s = await planned(t, {
    ...files,
    'delivery/toolkit/main.cpp': 'int main(){return 0;}',
    'delivery/second/package.json': JSON.stringify({ scripts: { start: 'node run.js' } }),
    'delivery/second/run.js': "console.log('ready');",
  });
  assert.deepEqual(s.choices.map((x) => x.entry).sort(), [
    'delivery/client/package.json',
    'delivery/second/package.json',
    'delivery/toolkit/main.cpp',
  ]);
});
test('fully browser-native sources may open without an export and follow their transitive module dependencies', async (t) => {
  const base = {
    'package.json': pkg,
    'index.html': '<script type="module" src="./src/app.js"></script>',
    'src/app.js': "import {answer} from './answer.js';document.title=String(answer);",
    'src/answer.js': 'export const answer=42;',
  };
  const p = await planned(t, base);
  assert.equal(p.choices[0].browserBuild.kind, 'source');
  for (const code of [
    "import 'missing-library';",
    "import('./absent.js');",
    'console.log(import.meta.env.VITE_PORT);',
    "import './style.css';",
    "const f=require('fs');",
  ]) {
    const q = await planned(t, { ...base, 'src/answer.js': code });
    assert.equal(q.choices[0].browserBuild, undefined, code);
  }
});
test('incomplete bundles, unsupported scripts and stale output cannot stand in for source', async (t) => {
  for (const [file, code] of [
    ['delivery/client/dist/assets/main.js', "export * from './absent.js';"],
    ['delivery/client/dist/assets/main.js', "import('https://external.invalid/mod.js');"],
    ['delivery/client/dist/assets/main.js', "require('unbundled');"],
    ['delivery/client/dist/styles.css', 'body{background:url(missing.png)}'],
    ['delivery/client/dist/index.html', '<script src="https://cdn.invalid/missing.js"></script>'],
  ]) {
    const p = await planned(t, { ...files, [file]: code });
    assert.equal(p.choices[0].browserBuild, undefined, file);
  }
  const root = await project(t, files);
  await fs.utimes(path.join(root, 'delivery/client/src/main.jsx'), 1700000200, 1700000200);
  const snapshot = await snapshotProject(root);
  try {
    assert.equal(projectChoices(await planProject(snapshot))[0].browserBuild, undefined);
  } finally {
    await snapshot.close();
  }
});
test('only unavailable infrastructure can activate a browser-only surface and the requested application identity survives', async (t) => {
  const root = await project(t, files);
  let scan = 0,
    probes = 0;
  const studio = new Studio('http://127.0.0.1:4111', {
    scanInput: async () => {
      scan++;
    },
    findEngine: async () => {
      probes++;
      throw engineUnavailable('missing');
    },
  });
  t.after(() => studio.close());
  await studio.open(root);
  await studio.current.run.job;
  const state = studio.state();
  assert.equal(state.run.status, 'running');
  assert.equal(state.run.browserSurface.kind, 'build');
  assert.equal(scan, 1);
  assert.equal(probes, 1);
  const response = await readPreview(state.run.preview, '/');
  assert.match(await response.text(), /<title>Counter<\/title>/);
  assert.equal((await readPreview(state.run.preview, '/assets/chunk.js')).status, 200);
  assert.equal((await readPreview(state.run.preview, '/missing.js')).status, 404);
  assert.equal((await readPreview(state.run.preview, '/api/items', 'text/html')).status, 404);
  assert.match(
    await (await readPreview(state.run.preview, '/client-route', 'text/html')).text(),
    /<title>Counter<\/title>/,
  );
  assert.equal(launchChoice(studio.current.run).entry, 'delivery/client/package.json');
  const wrong = new Studio('http://127.0.0.1:4111', {
    scanInput: async () => {
      throw Error('Scan unavailable');
    },
    findEngine: async () => {
      throw Error('Should never be called');
    },
  });
  t.after(() => wrong.close());
  await wrong.open(root);
  await wrong.current.run.job;
  assert.match(wrong.state().run.error, /Scan unavailable/);
  assert.ok(!wrong.state().run.preview);
  const other = new Studio('http://127.0.0.1:4111', {
    scanInput: async () => {},
    findEngine: async () => {
      throw Error('Unexpected provider failure');
    },
  });
  t.after(() => other.close());
  await other.open(root);
  await other.current.run.job;
  assert.ok(!other.state().run.preview);
  assert.match(other.state().run.error, /Unexpected provider failure/);
});
async function readPreview(origin, pathname, accept = '*/*') {
  const url = new URL(origin);
  return new Promise((resolve, reject) => {
    const req = get(
      { hostname: '127.0.0.1', port: url.port, path: pathname, headers: { host: url.host, accept } },
      async (res) => {
        try {
          const parts = [];
          for await (const part of res) parts.push(part);
          resolve(new Response(Buffer.concat(parts), { status: res.statusCode }));
        } catch (e) {
          reject(e);
        }
      },
    );
    req.on('error', reject);
  });
}

test('renaming and nesting independent applications preserves the same choices across languages', async (t) => {
  const programs = {
    python: ['run.py', "if __name__ == '__main__': print(42)"],
    cpp: ['run.cpp', 'int main(){return 0;}'],
    go: ['main.go', 'package main\nfunc main(){println(42)}'],
    java: [
      'Main.java',
      'class Main { public static void main(String[] args) { System.out.println(42); } }',
    ],
    rust: ['main.rs', 'fn main(){println!("ready");}'],
    node: ['package.json', '{"scripts":{"start":"node task.cjs"}}'],
  };
  for (const [lang, [entry, source]] of Object.entries(programs))
    for (const outer of ['', 'delivery/release/']) {
      const a = outer + 'areas/ledger/',
        b = outer + 'client tools/timetable/',
        inventory = {
          [a + entry]: source,
          [b + 'welcome.htm']: '<title>Timetable</title>',
          [outer + '.review/assets.css']: 'body{}',
          [b + 'data/seed.sql']: 'select 1;',
        };
      if (lang === 'node') inventory[a + 'task.cjs'] = 'console.log(42)';
      const p = await planned(t, inventory);
      assert.deepEqual(
        p.choices.map((c) => c.entry).sort(),
        [a + entry, b + 'welcome.htm'].sort(),
        lang + ' ' + outer,
      );
    }
});
test('TypeScript browser modules resolve unique local imports and ordinary stylesheet imports from the captured source', async (t) => {
  const base = {
    'package.json': pkg,
    'index.html': '<script type="module" src="./src/main.ts"></script>',
    'src/main.ts':
      "import './screen.css';import {answer} from './counter'; document.title=String(answer);",
    'src/screen.css': 'body{color:green}',
    'src/counter.ts': 'export const answer:number=42;',
  };
  const p = await planned(t, base);
  assert.equal(p.choices[0].browserBuild?.kind, 'source');
  const ambiguous = await planned(t, { ...base, 'src/counter.js': 'export const answer=7;' });
  assert.equal(ambiguous.choices[0].browserBuild, undefined);
  const dynamic = await planned(t, { ...base, 'src/main.ts': "const mod='./counter.ts';import(mod)" });
  assert.equal(dynamic.choices[0].browserBuild, undefined);
  const studio = new Studio('http://127.0.0.1:4101', {
    scanInput: async () => {},
    findEngine: async () => {
      throw engineUnavailable('missing');
    },
  });
  t.after(() => studio.close());
  await studio.open(p.root);
  await studio.current.run.job;
  const origin = studio.state().run.preview;
  const main = await (await readPreview(origin, '/src/main.ts')).text();
  assert.match(main, /screen\.css\?__tracecode_stylesheet/);
  assert.match(main, /counter\.ts/);
  const style = await readPreview(origin, '/src/screen.css?__tracecode_stylesheet');
  assert.match(await style.text(), /createElement\("link"\)/);
});
test('a historical browser build is tied to a captured content receipt rather than restore-time file timestamps', async (t) => {
  const p = await planned(t, files),
    entry = p.choices[0],
    receipt = entry.browserBuild.receipt;
  await fs.utimes(path.join(p.root, 'delivery/client/src/main.jsx'), 1700000900, 1700000900);
  const snap = await snapshotProject(p.root);
  t.after(() => snap.close());
  assert.equal(
    projectChoices(await planProject(snap, { historicalReceipt: receipt }))[0].browserBuild?.receipt,
    receipt,
  );
  await fs.writeFile(path.join(p.root, 'delivery/client/src/main.jsx'), 'export default 12;');
  const newer = await snapshotProject(p.root);
  t.after(() => newer.close());
  assert.equal(
    projectChoices(await planProject(newer, { historicalReceipt: receipt }))[0].browserBuild,
    undefined,
  );
});

test('explicit CMake and solution membership identify one application without hiding an unrelated sibling', async (t) => {
  const cmake = await planned(t, {
    'native/CMakeLists.txt':
      'project(Survey)\nadd_subdirectory(core)\nadd_executable(survey "src/main.cpp")',
    'native/src/main.cpp': 'int main(){return 0;}',
    'native/core/CMakeLists.txt': 'add_executable(core core.cpp)',
    'native/core/core.cpp': 'int main(){return 0;}',
    'toolshelf/main.cpp': 'int main(){return 0;}',
  });
  assert.deepEqual(cmake.choices.map((v) => v.entry).sort(), [
    'native/CMakeLists.txt',
    'toolshelf/main.cpp',
  ]);
  const net = await planned(t, {
    'Studio.sln': 'Project("{id}") = "Desk", "suite/Desk.csproj", "{project}"',
    'suite/Desk.csproj':
      '<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><OutputType>Exe</OutputType><TargetFramework>net8.0</TargetFramework></PropertyGroup></Project>',
    'library/Core.csproj':
      '<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net8.0</TargetFramework></PropertyGroup></Project>',
  });
  assert.deepEqual(
    net.choices.map((v) => v.entry),
    ['suite/Desk.csproj'],
  );
});
test('a compiled project waits for a real choice and resumes the captured artifact or cancels on close', async () => {
  const artifacts = [
    { name: 'report', path: '/build/report' },
    { name: 'draw', path: '/build/draw' },
  ];
  const controller = new AbortController(),
    states = [],
    session = { signal: controller.signal, phase: (x) => states.push(x) };
  const waiting = builtProgram(session, artifacts);
  assert.equal(states.at(-1), 'choose-executable');
  assert.equal(session.chooseProgram('other'), false);
  assert.equal(session.chooseProgram('draw'), true);
  assert.equal(await waiting, '/build/draw');
  assert.equal(session.chooseProgram, undefined);
  assert.equal(await builtProgram(session, artifacts), '/build/draw');
  delete session.executable;
  const abandoned = builtProgram(session, artifacts);
  controller.abort();
  await assert.rejects(abandoned);
  assert.equal(session.chooseProgram, undefined);
});

test('one oversized launch declaration cannot prevent another application in the folder from opening', async (t) => {
  const p = await planned(t, {
    'broken/Dockerfile': '#'.repeat(2 * 1024 * 1024 + 1),
    'ready/main.html': '<title>Ready application</title>',
  });
  assert.equal(p.choices.find((x) => x.entry === 'ready/main.html').adapter, 'static');
  assert.match(p.targets.find((x) => x.entry === 'broken/Dockerfile').blocked, /inspection limit/);
});
