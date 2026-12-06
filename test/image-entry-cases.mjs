import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { withFiles } from './compose-workspace-cases.mjs';

export const pythonImage = 'python:3.12.12-slim-bookworm';
function page(title, withApi = false) {
  return (
    '<!doctype html><title>' +
    title +
    '</title><h1>' +
    title +
    '</h1><label>Dispatch note <input></label>' +
    (withApi ? '<button>Read platform</button><output></output><script src="client.js"></script>' : '')
  );
}
export function dispatchFiles() {
  return {
    'compose.yaml': [
      'services:',
      '  amber:',
      '    build: {context: ., dockerfile: deploy/editions.dockerfile, target: amber}',
      '    ports: ["17691:6100", "17692:8210"]',
      '    networks: [amber]',
      '  blue:',
      '    build: {context: ., dockerfile: deploy/editions.dockerfile, target: blue}',
      '    ports: ["17693:6100", "17694:8210"]',
      '    networks: [blue]',
      '  directory:',
      '    image: node:24.12.0-bookworm-slim',
      '    command: ["node", "/app/service.cjs"]',
      '    ports: ["17719:8119"]',
      '    volumes: ["./records:/app:ro"]',
      '    networks: [records]',
      'networks: {amber: {}, blue: {}, records: {}}',
    ].join('\n'),
    'deploy/editions.dockerfile': [
      'ARG RUNTIME=' + pythonImage,
      'FROM scratch AS shelves',
      'COPY ["web editions/amber/", "/shelves/amber/"]',
      'COPY ["web editions/blue/", "/shelves/blue/"]',
      'FROM $RUNTIME AS reader',
      'WORKDIR /srv',
      'EXPOSE 6100 8210',
      'CMD ["python", "-m", "http.server", "8210", "--bind", "0.0.0.0", "--directory", "/srv"]',
      'FROM reader AS amber',
      'COPY --from=shelves /shelves/amber/ /srv/',
      'FROM reader AS blue',
      'COPY --from=shelves /shelves/blue/ /srv/',
    ].join('\n'),
    'web editions/amber/index.html': page('Amber timetable', true),
    'web editions/amber/client.js':
      "document.querySelector('button').onclick=async()=>{const r=await fetch('http://localhost:17719/service/platform');document.querySelector('output').textContent=(await r.json()).platform;};",
    'web editions/blue/index.html': page('Blue timetable'),
    'records/service.cjs':
      "require('node:http').createServer((q,r)=>{r.setHeader('Content-Type','application/json');r.end(JSON.stringify({platform:'Platform four'}));}).listen(8119,'0.0.0.0');",
  };
}
export function siblingFiles() {
  return {
    'compose.yaml':
      'services:\n  station:\n    build: {context: ./site, dockerfile: ../deployment/Station.dockerfile}\n    ports: ["17725:8125"]\n',
    'deployment/Station.dockerfile':
      'FROM ' +
      pythonImage +
      '\nWORKDIR /srv\nCOPY . /srv/\nEXPOSE 8125\nCMD ["python","-m","http.server","8125","--directory","/srv"]\n',
    'deployment/Station.dockerfile.dockerignore': 'filtered.txt\n',
    'site/.dockerignore': 'allowed.txt\n',
    'site/index.html': page('Harbour station'),
    'site/allowed.txt': 'recipe-specific rules take precedence',
    'site/filtered.txt': 'this fixture file is omitted from the build',
    'deployment/outside.txt': 'outside the context',
  };
}
export function mountedFiles() {
  return {
    'compose.yaml': [
      'services:',
      '  ferry:',
      '    image: php:8.3-cli',
      '    command: ["php", "-S", "0.0.0.0:8129", "-t", "/board"]',
      '    volumes: ["./ferry:/board:ro"]',
      '    networks: [water]',
      '  rail:',
      '    image: ' + pythonImage,
      '    command: ["python", "-m", "http.server", "8130", "--directory", "/board"]',
      '    volumes: ["./rail:/board:ro"]',
      '    networks: [land]',
      'networks: {water: {}, land: {}}',
    ].join('\n'),
    'ferry/index.html': page('Ferry departures'),
    'rail/index.html': page('Rail departures'),
  };
}
export function ignoredFiles() {
  return {
    Dockerfile:
      'FROM ' +
      pythonImage +
      '\nWORKDIR /srv\nCOPY . /srv/\nEXPOSE 8125\nCMD ["python","-m","http.server","8125","--directory","/srv"]',
    'index.html': page('Archive desk'),
    '.dockerignore': 'records/**\n!records/public.txt\nDockerfile\n.dockerignore\n',
    'records/public.txt': 'Public record',
    'records/local.txt': 'Local draft',
  };
}
const image = (recipe, files = {}) => ({ Dockerfile: recipe, ...files });
const service = (recipe, build, extras = {}) => ({
  'compose.yaml': 'services:\n  reader:\n    build: ' + build + '\n',
  'images/Reader.dockerfile': recipe,
  ...extras,
});
const base = 'FROM ' + pythonImage + '\n';
const cmd = 'CMD ["python","-m","http.server","8251","--directory","/www"]\n';
const routes = (rows) =>
  rows
    .filter((t) => t.adapter === 'image-project')
    .map((t) => [t.composition.primary, t.port ?? null])
    .sort();
const cases = [
  [
    'literal image control',
    () => image(base + 'EXPOSE 8240/tcp 5555/udp'),
    (x) => assert.deepEqual(routes(x.choices), [['app', 8240]]),
  ],
  [
    'scoped image port',
    () => image(base + 'ARG APP_PORT=8241\nENV SERVE_PORT=$APP_PORT\nEXPOSE $SERVE_PORT/tcp'),
    (x) => assert.deepEqual(routes(x.choices), [['app', 8241]]),
  ],
  [
    'unrelated stage keeps its own scope',
    () => image(base + 'ENV TEMP_PORT=8243\nFROM ' + pythonImage + '\nEXPOSE $TEMP_PORT'),
    (x) => assert.deepEqual(routes(x.choices), [['app', null]]),
  ],
  [
    'parallel ENV assignments use the preceding values',
    () => image(base + 'ENV OLD=8243\nENV OLD=9999 LIVE=$OLD\nEXPOSE $LIVE'),
    (x) => assert.deepEqual(routes(x.choices), [['app', 8243]]),
  ],
  [
    'selected build target supplies private port',
    () =>
      service(
        base +
          'EXPOSE 8640\nFROM ' +
          pythonImage +
          ' AS chosen\nARG LIVE=8244\nENV PORT=$LIVE\nEXPOSE $LIVE\nCMD python -m http.server $PORT --directory /www\nFROM scratch AS artifact\n',
        '{context: ., dockerfile: images/Reader.dockerfile, target: chosen}',
      ),
    (x) => assert.deepEqual(routes(x.choices), [['reader', 8244]]),
  ],
  [
    'literal argument list overrides stage default',
    () =>
      service(
        base +
          'ARG LIVE=8245\nENV PORT=$LIVE\nEXPOSE $PORT\nCMD python -m http.server $PORT --directory /www\n',
        '{context: ., dockerfile: images/Reader.dockerfile, args: ["LIVE=8246"]}',
      ),
    (x) => assert.deepEqual(routes(x.choices), [['reader', 8246]]),
  ],
  [
    'host-inherited argument stays blocked',
    () =>
      service(
        base + 'ARG LIVE\nEXPOSE $LIVE',
        '{context: ., dockerfile: images/Reader.dockerfile, args: ["LIVE"]}',
      ),
    (x) => assert.ok(x.targets.find((t) => t.entry === 'compose.yaml').blocked),
  ],
  [
    'actual file-server port wins over a diagnostic port',
    () => image(base + 'EXPOSE 6100 8251\n' + cmd),
    (x) => assert.deepEqual(routes(x.choices), [['app', 8251]]),
  ],
  [
    'explicit HTTP command without EXPOSE',
    () => image(base + cmd),
    (x) => assert.deepEqual(routes(x.choices), [['app', 8251]]),
  ],
  [
    'a proved page takes precedence over an HTTP diagnostics mapping',
    () => {
      const f = dispatchFiles();
      f['compose.yaml'] = f['compose.yaml'].replace(
        'ports: ["17691:6100", "17692:8210"]',
        'ports: [{target: 6100, published: "17691", app_protocol: http}, "17692:8210"]',
      );
      return f;
    },
    (x) =>
      assert.deepEqual(routes(x.choices), [
        ['amber', 8210],
        ['blue', 8210],
      ]),
  ],
  [
    'a package-owned index remains associated with the image that ships it',
    () => {
      const f = dispatchFiles();
      f['web editions/amber/package.json'] = JSON.stringify({
        name: 'amber-station',
        scripts: { dev: 'vite' },
        devDependencies: { vite: '5.4.0' },
      });
      return f;
    },
    (x) => {
      assert.equal(x.choices.length, 2);
      assert.deepEqual(routes(x.choices), [
        ['amber', 8210],
        ['blue', 8210],
      ]);
      assert.equal(
        x.choices.find((t) => t.composeSelection.service === 'amber').companion.service,
        'directory',
      );
    },
  ],
  [
    'two sites shipped from one context',
    dispatchFiles,
    (x) => {
      assert.deepEqual(routes(x.choices), [
        ['amber', 8210],
        ['blue', 8210],
      ]);
      assert.equal(x.choices.length, 2);
      assert.deepEqual(x.choices.map((t) => t.title).sort(), ['Amber timetable', 'Blue timetable']);
    },
  ],
  [
    'browser route belongs to the correct image',
    dispatchFiles,
    (x) => {
      const a = x.choices.find((t) => t.composeSelection?.service === 'amber'),
        b = x.choices.find((t) => t.composeSelection?.service === 'blue');
      assert.deepEqual(a?.composition.serviceNames.toSorted(), ['amber', 'directory']);
      assert.equal(a.companion?.service, 'directory');
      assert.deepEqual(b?.composition.serviceNames, ['blue']);
    },
  ],
  [
    'unshipped independent document remains available',
    () => ({ ...dispatchFiles(), 'separate/index.html': page('Separate reference') }),
    (x) => {
      assert.equal(x.choices.length, 3);
      assert.deepEqual(routes(x.choices), [
        ['amber', 8210],
        ['blue', 8210],
      ]);
      assert.ok(x.choices.some((t) => t.entry === 'separate/index.html'));
    },
  ],
  [
    'last copy selects the displayed edition',
    () =>
      image(base + 'WORKDIR /www\nCOPY first/ /www/\nCOPY second/ /www/\n' + cmd, {
        'first/index.html': page('Draft'),
        'second/index.html': page('Final'),
      }),
    (x) => {
      assert.deepEqual(x.choices.map((t) => t.entry).sort(), ['Dockerfile', 'first/index.html']);
    },
  ],
  [
    'opaque mutation leaves source unattributed',
    () =>
      image(base + 'COPY draft/ /www/\nRUN echo Generated > /www/index.html\n' + cmd, {
        'draft/index.html': page('Draft'),
      }),
    (x) => assert.ok(x.choices.some((t) => t.entry === 'draft/index.html')),
  ],
  [
    'registry images use their own mounted documents',
    mountedFiles,
    (x) => {
      assert.deepEqual(routes(x.choices), [
        ['ferry', 8129],
        ['rail', 8130],
      ]);
      assert.equal(x.choices.length, 2);
    },
  ],
  [
    'external recipe with an in-project context',
    siblingFiles,
    (x) => {
      assert.equal(x.choices.length, 1);
      assert.equal(x.choices[0].entry, 'compose.yaml');
      assert.ok(!x.choices[0].blocked);
    },
  ],
];
export async function compare(product) {
  const load = (f) => import(pathToFileURL(path.resolve(product, f)));
  const { snapshotProject } = await load('lib/studio/snapshot.js'),
    { planProject, projectChoices } = await load('lib/studio/planner.js');
  const rows = [];
  for (const [name, build, verify] of cases) {
    await withFiles(build(), async (folder) => {
      const snap = await snapshotProject(folder);
      try {
        const targets = await planProject(snap),
          choices = projectChoices(targets);
        let passed = true;
        try {
          verify({ targets, choices });
        } catch {
          passed = false;
        }
        rows.push({
          name,
          passed,
          choices: choices.map((t) => ({
            entry: t.entry,
            primary: t.composition?.primary,
            port: t.port,
            blocked: t.blocked,
            title: t.title,
          })),
        });
      } finally {
        await snap.close();
      }
    });
  }
  return { total: rows.length, passed: rows.filter((r) => r.passed).length, cases: rows };
}
if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  const report = await compare(process.argv[2]);
  if (process.argv[3]) await fs.writeFile(process.argv[3], JSON.stringify(report, null, 2) + '\n');
  console.log(
    report.passed + '/' + report.total,
    report.cases.filter((r) => !r.passed).map((r) => r.name),
  );
}
