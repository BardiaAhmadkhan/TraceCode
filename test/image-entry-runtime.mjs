import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { chromium } from 'playwright-core';
import { withFiles } from './compose-workspace-cases.mjs';
import {
  dispatchFiles,
  mountedFiles,
  siblingFiles,
  ignoredFiles,
  pythonImage,
} from './image-entry-cases.mjs';
const { values } = parseArgs({
  options: { product: { type: 'string' }, only: { type: 'string' }, out: { type: 'string' } },
});
const product = path.resolve(values.product ?? fileURLToPath(new URL('..', import.meta.url)));
const load = (f) => import(pathToFileURL(path.join(product, f)));
const { startWorkbench } = await load('lib/server.js'),
  { call, detectEngine } = await load('lib/studio/engine.js'),
  { command } = await load('lib/studio/process.js');
const parentTag = 'tcstudio-' + randomBytes(9).toString('hex') + '-upstream:build';
const choices = {
  missing: {
    files: () => ({
      'compose.yaml':
        'services:\n  display:\n    image: alpine:3.23\n    command: ["busybox","missing-timetable-applet"]\n    ports: ["17741:8174"]\n',
    }),
    views: [],
    expectExit: true,
  },
  inherited: {
    files: () => ({
      Dockerfile: 'FROM ' + parentTag + '\nCOPY examples/board/ /srv/\n',
      'examples/board/index.html': '<title>Signal board</title><h1>Signal board</h1>',
    }),
    views: [['app', 'Signal board', 'examples/board/index.html']],
  },
  editions: {
    files: dispatchFiles,
    views: [
      ['amber', 'Amber timetable', 'web editions/amber/index.html'],
      ['blue', 'Blue timetable', 'web editions/blue/index.html'],
    ],
  },
  mounted: {
    files: mountedFiles,
    views: [
      ['ferry', 'Ferry departures', 'ferry/index.html'],
      ['rail', 'Rail departures', 'rail/index.html'],
    ],
  },
  sibling: { files: siblingFiles, views: [['station', 'Harbour station', 'site/index.html']] },
  ignored: { files: ignoredFiles, views: [['app', 'Archive desk', 'index.html']] },
};
const exe = [
  process.env.TRACECODE_BROWSER,
  chromium.executablePath(),
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  '/usr/bin/chromium',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
].find((p) => p && existsSync(p));
const browser = await chromium.launch({ headless: true, executablePath: exe });
async function exercise(name) {
  const spec = choices[name];
  assert.ok(spec);
  return withFiles(spec.files(), async (folder) => {
    const key = randomBytes(24).toString('hex'),
      wb = await startWorkbench({
        root: folder,
        db: ':memory:',
        port: 0,
        studioHome: true,
        desktop: { key },
      });
    const ctx = await browser.newContext(),
      observed = [];
    let provider, id, usesDirectory;
    const result = { fixture: name, views: [], hostApiRequests: observed };
    try {
      await ctx.route(wb.origin + '/**', (r) =>
        r.continue({ headers: { ...r.request().headers(), 'x-tracecode-desktop': key } }),
      );
      const page = await ctx.newPage();
      page.setDefaultTimeout(30000);
      page.on('request', (r) => {
        if (new URL(r.url()).port === '17719') observed.push(r.url());
      });
      await page.goto(wb.origin + '/studio');
      await page.getByRole('button', { name: 'Enter a path' }).click();
      await page.getByLabel('Project folder', { exact: true }).fill(folder);
      const opening = page.waitForResponse(
        (r) => r.url() === wb.origin + '/studio-api/open' && r.request().method() === 'POST',
      );
      await page.getByRole('button', { name: 'Open folder', exact: true }).click();
      assert.equal((await opening).status(), 200);
      const studio = await wb.getStudio(),
        p = studio.current;
      id = p.snapshot.lease.id;
      if (spec.expectExit) {
        assert.equal(p.launchChoices.length, 1);
        await p.run.job;
        provider = p.snapshot.provider;
        assert.equal(p.run.status, 'failed');
        assert.match(
          p.run.error,
          /Service display stopped \(exit \d+\).*port 8174.*applet is unavailable/i,
        );
        assert.equal(p.run.preview?.origin, undefined);
        result.diagnosis = p.run.error;
        return result;
      }
      assert.equal(p.launchChoices.length, spec.views.length);
      if (spec.views.length > 1) assert.equal(p.run, null);
      const frame = page.frameLocator('#application-frame');
      let lastPrefix;
      for (const [service, title, file] of spec.views) {
        if (spec.views.length > 1) {
          if (lastPrefix) await page.locator('#switch-application').click();
          const started = page.waitForResponse(
            (r) => r.url() === wb.origin + '/studio-api/launch' && r.request().method() === 'POST',
          );
          await page.getByRole('button', { name: new RegExp(title, 'i') }).click();
          await started;
        }
        const run = p.run;
        await run.job;
        assert.equal(
          run.status,
          'running',
          JSON.stringify({
            service,
            error: run.error,
            scans: run.security?.checks,
            tail: run.output.slice(-1200),
          }),
        );
        provider = p.snapshot.provider;
        if (lastPrefix)
          assert.equal(
            (
              await call(provider, [
                'ps',
                '-aq',
                '--filter',
                'label=org.tracecode.session=' + id,
                '--filter',
                'name=' + lastPrefix,
              ])
            )
              .toString()
              .trim(),
            '',
          );
        lastPrefix = run.runner.prefix;
        const h = frame.getByRole('heading', { name: title, exact: true });
        await h.waitFor();
        assert.equal(await h.getAttribute('data-tracecode-file'), file);
        assert.equal(await h.getAttribute('data-tracecode-hash'), p.snapshot.files.get(file).hash);
        const resultView = {
          service,
          title,
          file,
          port: run.resolved.port,
          workloads: run.resolved.services.map((s) => s.service).sort(),
          scans: run.security.checks
            .filter((c) => c.inputBytes != null)
            .map(({ subject, status, inputBytes, elapsedMs, budgetMs }) => ({
              subject,
              status,
              inputBytes,
              elapsedMs,
              budgetMs,
            })),
        };
        assert.equal(run.verifiedPage.file, file);
        if (name === 'inherited') {
          assert.equal(run.target.view, 'console');
          assert.equal(run.target.composition.port, undefined);
          assert.equal(run.resolved.observedWeb.port, 8275);
          resultView.confirmedInheritedCommand = true;
        }
        if (name === 'editions' && service === 'amber') {
          await frame.getByRole('button', { name: 'Read platform' }).click();
          await frame.getByText('Platform four', { exact: true }).waitFor();
          assert.deepEqual(resultView.workloads, ['amber', 'directory']);
          resultView.privateApi = 'Platform four';
        }
        if (name === 'editions' && service === 'blue') assert.deepEqual(resultView.workloads, ['blue']);
        if (name === 'sibling' || name === 'ignored') {
          const routes =
            name === 'sibling'
              ? ['/allowed.txt', '/filtered.txt', '/outside.txt', '/Station.dockerfile']
              : ['/records/public.txt', '/records/local.txt', '/Dockerfile', '/.dockerignore'];
          const statuses = await h.evaluate(
            async (_, paths) => Promise.all(paths.map((p) => fetch(p).then((r) => r.status))),
            routes,
          );
          assert.deepEqual(statuses, [200, 404, 404, 404]);
          resultView.buildInputs = Object.fromEntries(routes.map((k, i) => [k, statuses[i]]));
          usesDirectory = true;
        }
        const previousInteraction = run.interactions[0];
        await h.click();
        const deadline = Date.now() + 10000;
        while (
          (!run.interactions.length || run.interactions[0] === previousInteraction) &&
          Date.now() < deadline
        )
          await new Promise((resolve) => setTimeout(resolve, 50));
        assert.ok(run.interactions[0] && run.interactions[0] !== previousInteraction);
        resultView.recordedInteraction = true;
        result.views.push(resultView);
      }
      assert.deepEqual(observed, []);
    } finally {
      await ctx.close();
      await wb.close();
      if (provider && id) {
        for (const args of [
          ['ps', '-aq'],
          ['volume', 'ls', '-q'],
          ['network', 'ls', '-q'],
          ['image', 'ls', '-q'],
        ]) {
          assert.equal(
            (await call(provider, [...args, '--filter', 'label=org.tracecode.session=' + id]))
              .toString()
              .trim(),
            '',
          );
        }
        if (usesDirectory && provider.key === 'tracecode-wsl') {
          const prefix = provider.prefix.slice(0, provider.prefix.indexOf('--exec') + 1);
          await command(provider.program, [...prefix, 'test', '!', '-e', '/tmp/tracecode-build-' + id]);
          result.clientWorkspaceRemoved = true;
        }
        result.closedCleanly = true;
      }
    }
    return result;
  });
}
try {
  const report = [];
  for (const name of values.only ? [values.only] : Object.keys(choices)) {
    let engine;
    try {
      if (name === 'inherited') {
        engine = await detectEngine({ wake: true });
        await call(
          engine,
          [
            'build',
            '--pull=false',
            '--network',
            'none',
            '--label',
            'org.tracecode.session=' + randomUUID(),
            '-t',
            parentTag,
            '-',
          ],
          {
            input:
              'FROM ' +
              pythonImage +
              '\nWORKDIR /srv\nCMD ["python","-m","http.server","8275","--directory","/srv"]\n',
            timeout: 120000,
          },
        );
      }
      const r = await exercise(name);
      report.push(r);
      console.log(JSON.stringify(r));
    } finally {
      if (engine) await call(engine, ['image', 'rm', parentTag]);
    }
  }
  if (values.out) await fs.writeFile(values.out, JSON.stringify(report, null, 2) + '\n');
} finally {
  await browser.close();
}
