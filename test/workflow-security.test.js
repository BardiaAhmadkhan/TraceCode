import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { snapshotProject } from '../lib/studio/snapshot.js';
import { planProject, preferredTargets } from '../lib/studio/planner.js';
import { WorkflowRecorder } from '../lib/studio/workflow.js';
import { packageAdvisories, publicNpmVersions } from '../lib/studio/package-advisories.js';
import { scanDirectory, scanTimeBudget } from '../lib/studio/launch-scan.js';
import { ingestPreviewEvents } from '../lib/studio/preview-events.js';
import { localizeFletAsset } from '../lib/studio/flet-assets.js';

async function project(t, files) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'tracecode-discovery-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 3 }));
  for (const [name, source] of Object.entries(files)) {
    const output = path.join(root, name);
    await mkdir(path.dirname(output), { recursive: true });
    await writeFile(output, source);
  }
  const db = new DatabaseSync(path.join(root, 'store.sqlite'));
  db.exec('CREATE TABLE item(id INTEGER)');
  db.close();
  const p = await snapshotProject(root);
  t.after(() => p.close());
  return planProject(p);
}
test('a named Flet app wins over its supporting databases and helper programs', async (t) => {
  const targets = await project(t, {
    'src/Survey_main.py':
      "from survey_data import read_items\nimport flet as ft\nif __name__ == '__main__':\n    ft.app(target=read_items)\n",
    'src/survey_data.py': 'from sklearn.linear_model import Ridge\nimport sqlite3\n',
    'src/tools/build.py':
      "import sys\nif sys.version_info[:2] != (3, 10): raise ValueError()\nentry = 'Survey_main.py'\n",
    'src/not_an_app.py': '"""if __name__ == \'__main__\':\nimport made_up_name"""\n',
  });
  const choices = preferredTargets(targets);
  assert.equal(choices.length, 1);
  const [primary] = choices;
  assert.equal(primary.entry, 'src/Survey_main.py');
  assert.equal(primary.image, 'python:3.10.19-slim-bookworm');
  assert.deepEqual(
    new Set(primary.wheelRequirements),
    new Set(['flet[web]==0.28.3', 'scikit-learn', 'fastapi<0.145']),
  );
  assert.ok(targets.some((t) => t.view === 'database'));
  assert.equal(primary.runtime.requirements[0].file, 'src/tools/build.py');
});
test('ambiguous executable targets and unresolved import names keep the database secondary', async (t) => {
  const targets = await project(t, {
    'apps/a/main.py': "if __name__=='__main__': print('A')",
    'apps/b/main.py': "if __name__=='__main__': print('B')",
  });
  assert.equal(preferredTargets(targets).length, 2);
  const other = await project(t, {
    'Grove_main.py': "import project_private_sdk\nif __name__ == '__main__': print('opening')",
  });
  assert.deepEqual(preferredTargets(other), []);
  assert.match(other.find((t) => t.entry === 'Grove_main.py').blocked, /project_private_sdk/);
});
test('package advisory scans validate each page and stop on a known malware verdict', async () => {
  const packages = [{ ecosystem: 'PyPI', name: 'sample-package', version: '1.0' }],
    signal = new AbortController().signal;
  const replies = [
    { results: [{ vulns: [{ id: 'GHSA-test-advisory' }], next_page_token: 'two' }] },
    { results: [{ vulns: [{ id: 'MAL-TEST-01' }] }] },
  ];
  const calls = [];
  const lookup = async (url, config) => {
    calls.push(JSON.parse(config.body));
    return Response.json(replies.shift());
  };
  await assert.rejects(
    packageAdvisories(packages, signal, lookup),
    /Blocked sample-package 1.0.*MAL-TEST-01/,
  );
  assert.equal(calls[1].queries[0].page_token, 'two');
  await assert.rejects(
    packageAdvisories(packages, signal, async () => Response.json({ results: [] })),
    /incomplete/,
  );
  const report = await packageAdvisories(packages, signal, async () =>
    Response.json({ results: [{ vulns: [{ id: 'GHSA-test-advisory' }] }] }),
  );
  assert.equal(report.findings.length, 1);
  const lock = {
    packages: {
      a: {
        resolved: 'https://registry.npmjs.org/@scope/name/-/name-1.2.3.tgz',
        version: '1.2.3',
        integrity: 'sha512-x',
      },
      b: {
        resolved: 'https://registry.company.invalid/private/-/private.tgz',
        version: '1',
        integrity: 'sha512-x',
      },
      c: { link: true, version: '1' },
    },
  };
  assert.deepEqual(publicNpmVersions(lock), [
    { ecosystem: 'npm', name: '@scope/name', version: '1.2.3' },
  ]);
});
test('a detection or an unavailable antivirus blocks execution and uses non-remediating scans', async () => {
  const signal = new AbortController().signal;
  for (const [system, code] of [
    ['win32', 2],
    ['linux', 1],
    ['win32', -1],
  ]) {
    await assert.rejects(
      scanDirectory('project', signal, {
        system,
        execute: async (p, a) => {
          assert.ok(a.includes(system === 'win32' ? '-DisableRemediation' : '--infected'));
          return code;
        },
      }),
      /blocked/,
    );
  }
  await assert.rejects(
    scanDirectory('project', signal, {
      system: 'linux',
      execute: async () => {
        throw Error('missing');
      },
    }),
    /ClamAV could not start/,
  );
});
test('workflow bounds preserve gesture order, exclude unrelated frames, and report omissions', () => {
  const r = new WorkflowRecorder(),
    a = r.begin();
  assert.throws(() => r.begin(), /current recording/);
  const span = (i, id, time) => ({
    kind: 1,
    name: 'Click button',
    traceId: i.toString(16).padStart(32, '0'),
    startTimeUnixNano: String(time),
    attributes: [
      ['tracecode.layer', 'ui'],
      ['tracecode.workflow.id', id],
      ['tracecode.workflow.step', 'Step ' + i],
    ].map(([key, value]) => ({ key, value: { stringValue: value } })),
  });
  r.observe(span(500, 'other', 1));
  r.observe(span(2, a.id, 20));
  r.observe(span(1, a.id, 10));
  r.observe(span(2, a.id, 20));
  for (let i = 3; i <= 65; i++) r.observe(span(i, a.id, 100 + i));
  const out = r.end(a.id);
  assert.equal(out.steps.length, 64);
  assert.equal(out.steps[0].label, 'Step 1');
  assert.ok(out.selection.limited);
  assert.equal(r.state(), null);
  const next = r.begin();
  assert.deepEqual(r.end(a.id), out);
  assert.equal(r.state().id, next.id);
  assert.throws(() => r.end('unknown'), /no longer/);
  assert.throws(() => r.end(next.id), /Use a control/);
  assert.ok(r.end(next.id, true).cancelled);
});
test('the preview event channel accepts only interface and HTTP evidence', () => {
  const event = {
    kind: 1,
    name: 'Click button',
    attributes: [
      { key: 'tracecode.layer', value: { stringValue: 'ui' } },
      { key: 'unrelated', value: { stringValue: 'private' } },
    ],
  };
  let saved;
  const run = { telemetry: (p) => (saved = p) };
  ingestPreviewEvents(run, [event]);
  const s = saved.resourceSpans[0].scopeSpans[0].spans[0];
  assert.equal(s.attributes.length, 1);
  assert.throws(
    () =>
      ingestPreviewEvents(run, [
        { ...event, attributes: [{ key: 'tracecode.layer', value: { stringValue: 'database' } }] },
      ]),
    /only report/,
  );
});
test('legacy Flet bootstrap is localized only for the matching renderer revision', () => {
  const p = '/flutter_bootstrap.js',
    fixture = Buffer.from(
      '18b71d647a292a980abb405ac7d16fe1f0b20434 renderer: webRenderer ; initializeEngine({useColorEmoji: true})',
    );
  assert.ok(localizeFletAsset(p, fixture).toString().includes('canvasKitBaseUrl: "/.tracecode/flet/"'));
  const modern = Buffer.from('renderer: webRenderer');
  assert.equal(localizeFletAsset(p, modern), modern);
});

test('the measured scan budget preserves small checks, bounds large inputs, and keeps incomplete or cancelled results blocked', async () => {
  const m = 1024 * 1024;
  assert.equal(scanTimeBudget(), 300000);
  assert.equal(scanTimeBudget(128 * m), 300000);
  assert.equal(scanTimeBudget(400 * m), 572000);
  assert.equal(scanTimeBudget(2048 * m), 900000);
  const signal = new AbortController().signal;
  const observed = [];
  await scanDirectory('fixture', signal, {
    system: 'win32',
    bytes: 400 * m,
    execute: async (program, args, token, limit) => {
      observed.push(limit);
      assert.ok(args.includes('-DisableRemediation'));
      assert.equal(token, signal);
      return 0;
    },
  });
  assert.deepEqual(observed, [572000]);
  await assert.rejects(
    scanDirectory('fixture', signal, {
      system: 'win32',
      bytes: 400 * m,
      execute: async () => {
        throw Object.assign(Error('Timed out'), { code: 'SCAN_TIME_LIMIT' });
      },
    }),
    /10 minutes.*no completed scan.*blocked/,
  );
  await assert.rejects(
    scanDirectory('fixture', signal, { system: 'linux', execute: async () => null }),
    /stopped before returning.*blocked/,
  );
  const cancel = new AbortController();
  await assert.rejects(
    scanDirectory('fixture', cancel.signal, {
      execute: async () => {
        cancel.abort(Error('Closed by user'));
        return 0;
      },
    }),
    /Closed by user/,
  );
});
