import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { randomBytes, randomUUID } from 'node:crypto';
import { parseArgs } from 'node:util';
import { chromium } from 'playwright-core';
import { withFiles } from './compose-workspace-cases.mjs';
import { layeredFiles, serviceOrder, surfaceFiles, overrideFiles } from './layered-compose-fixture.mjs';
const { values } = parseArgs({
  options: {
    product: { type: 'string' },
    out: { type: 'string' },
    'cancel-open': { type: 'boolean' },
    choices: { type: 'boolean' },
    override: { type: 'boolean' },
    expected: { type: 'string' },
  },
});
const source = values.product ?? fileURLToPath(new URL('..', import.meta.url));
const load = (f) => import(pathToFileURL(path.resolve(source, f)));
const { startWorkbench } = await load('lib/server.js'),
  { call } = await load('lib/studio/engine.js'),
  { removeGuestResources } = await load('lib/studio/leases.js');
const executablePath = [
  process.env.TRACECODE_BROWSER,
  chromium.executablePath(),
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  '/usr/bin/chromium',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
].find((p) => p && existsSync(p));
const browser = await chromium.launch({ headless: true, executablePath });
const pause = (ms) => new Promise((r) => setTimeout(r, ms));
const started = performance.now();
let result;
try {
  await withFiles(
    values.choices ? surfaceFiles() : values.override ? overrideFiles() : layeredFiles(),
    async (folder) => {
      const key = randomBytes(24).toString('hex'),
        wb = await startWorkbench({
          root: folder,
          db: ':memory:',
          port: 0,
          studioHome: true,
          desktop: { key },
        }),
        context = await browser.newContext();
      let lease, provider;
      try {
        await context.route(wb.origin + '/**', (r) =>
          r.continue({ headers: { ...r.request().headers(), 'x-tracecode-desktop': key } }),
        );
        const page = await context.newPage();
        page.setDefaultTimeout(25000);
        await page.goto(wb.origin + '/studio');
        await page.getByRole('button', { name: 'Enter a path' }).click();
        await page.getByLabel('Project folder', { exact: true }).fill(folder);
        const opened = page.waitForResponse(
          (r) => r.url() === wb.origin + '/studio-api/open' && r.request().method() === 'POST',
        );
        await page.getByRole('button', { name: 'Open folder', exact: true }).click();
        await opened;
        const studio = await wb.getStudio(),
          p = studio.current,
          run = p.run;
        lease = p.snapshot.lease.id;
        if (values.choices) {
          assert.equal(run, null);
          assert.equal(p.launchChoices.length, 2);
          const counts = [],
            displays = [],
            frame = page.frameLocator('#application-frame');
          let previousPrefix;
          for (const name of ['bookings', 'arrivals']) {
            if (previousPrefix) await page.locator('#switch-application').click();
            await page
              .getByRole('heading', {
                name: previousPrefix ? 'Switch application' : 'Choose an application',
              })
              .waitFor();
            const opening = page.waitForResponse(
              (r) => r.url() === wb.origin + '/studio-api/launch' && r.request().method() === 'POST',
            );
            await page.getByRole('button', { name: new RegExp(name + ' .*compose', 'i') }).click();
            await opening;
            const selected = p.run;
            await selected.job;
            provider = p.snapshot.provider;
            assert.equal(selected.status, 'running', selected.error);
            await frame.getByRole('heading', { name: name + ' desk' }).waitFor();
            assert.deepEqual(selected.resolved.services.map((s) => s.service).sort(), [
              name,
              name + '-records',
            ]);
            if (previousPrefix)
              assert.equal(
                (
                  await call(provider, [
                    'ps',
                    '-aq',
                    '--filter',
                    'name=' + previousPrefix,
                    '--filter',
                    'label=org.tracecode.session=' + lease,
                  ])
                )
                  .toString()
                  .trim(),
                '',
              );
            counts.push(selected.resolved.services.length);
            displays.push(name + ' desk');
            previousPrefix = selected.runner.prefix;
          }
          result = {
            choices: displays,
            automaticStartsBeforeChoice: 0,
            workloadsPerSelection: counts,
            definedWorkloads: 4,
            previousRuntimeRemoved: true,
          };
          return;
        }
        assert.equal(p.launchChoices.length, 1);
        assert.ok(run, p.targets.map((t) => t.blocked ?? t.entry).join(', '));
        if (values.override) {
          await run.job;
          provider = p.snapshot.provider;
          assert.equal(run.status, 'running', run.error);
          const title = await page
            .frameLocator('#application-frame')
            .getByRole('heading')
            .innerText({ timeout: 30000 });
          assert.equal(title, values.expected ?? 'Local timetable');
          result = {
            observedTitle: title,
            entry: run.target.entry,
            usedCommand: run.target.composition.services[0].command,
          };
          return;
        }
        if (values['cancel-open']) {
          for (let i = 0; i < 200 && !run.runner?.collectors.size; i++) await pause(100);
          assert.ok(run.runner?.collectors.size, 'A private collector actually started before closing');
          provider = p.snapshot.provider;
          await studio.close();
          result = { cancelledDuringStartup: true };
          return;
        }
        await run.job;
        provider = p.snapshot.provider;
        assert.equal(run.status, 'running', (run.error ?? '') + ' ' + run.output.slice(-1600));
        assert.ok(run.preview);
        const frame = page.frameLocator('#application-frame');
        await frame.getByRole('heading', { name: 'Harbour departures' }).waitFor();
        await frame.getByLabel('Dispatch note').fill('unsent operator note');
        await frame.getByRole('button', { name: 'Check departure' }).click();
        const received = await frame.locator('body').evaluate(async () => {
          const r = await fetch('/departure');
          return { status: r.status, text: await r.text() };
        });
        assert.equal(received.status, 200, received.text);
        assert.deepEqual(JSON.parse(received.text), {
          edition: 'Local timetable',
          departure: 'Bay 4',
          desk: 'North desk',
        });
        await frame.getByText('Local timetable · Bay 4 · North desk', { exact: true }).waitFor();
        const visible = await frame
          .locator('body')
          .evaluate(async () => await (await fetch('/visibility')).json());
        assert.deepEqual(visible.sort(), ['dispatch', 'register']);
        const spec = run.target.composition;
        const networks = run.runner.networkIds;
        assert.equal(networks.size, 4);
        assert.equal(run.runner.collectors.size, 3);
        for (const [logical, physical] of networks) {
          assert.equal(
            (await call(provider, ['network', 'inspect', '--format', '{{.Internal}}', physical]))
              .toString()
              .trim(),
            'true',
            logical,
          );
        }
        for (const svc of spec.services) {
          const container = run.runner.prefix + '-' + svc.name;
          const map = JSON.parse(
            await call(provider, [
              'inspect',
              '--format',
              '{{json .NetworkSettings.Networks}}',
              container,
            ]),
          );
          assert.deepEqual(
            Object.keys(map).sort(),
            svc.networks.map((n) => networks.get(n.name)).sort(),
          );
          for (const net of svc.networks)
            for (const alias of net.aliases)
              assert.ok(map[networks.get(net.name)].Aliases.includes(alias));
          const ports = JSON.parse(
            await call(provider, [
              'inspect',
              '--format',
              '{{json .HostConfig.PortBindings}}',
              container,
            ]),
          );
          assert.deepEqual(Object.keys(ports ?? {}), []);
        }
        for (const [network, collector] of run.runner.collectors) {
          const nets = JSON.parse(
            await call(provider, [
              'inspect',
              '--format',
              '{{json .NetworkSettings.Networks}}',
              collector.name,
            ]),
          );
          assert.deepEqual(Object.keys(nets), [networks.get(network)]);
        }
        const exported = [];
        for (const [i, role] of serviceOrder.entries()) {
          const traceId = String(i + 1).padStart(32, '0');
          for (let j = 0; j < 35; j++) {
            const doc = await fetch(p.archive.origin + '/api/query/get_trace?traceId=' + traceId).then(
              (r) => (r.ok ? r.json() : null),
            );
            if (doc?.spans?.some((s) => s.name === 'Ready ' + role)) {
              exported.push(role);
              break;
            }
            await pause(130);
          }
        }
        assert.deepEqual(exported, serviceOrder, 'Every isolated service can report its startup trace');
        const sink = run.runner.collectors.get('archive');
        const processes = async () =>
          JSON.parse(
            (
              await call(provider, [
                'inspect',
                '--format',
                '{{json .State.Pid}}',
                run.runner.prefix + '-auditor',
              ])
            ).toString(),
          );
        const previousPid = await processes();
        await call(provider, ['stop', '-t', '1', sink.name]);
        for (let i = 0; i < 150 && !sink.state.recoveries; i++) await pause(100);
        assert.equal(sink.state.recoveries, 1, 'Trace collection should automatically reconnect');
        assert.equal(await processes(), previousPid, 'The service itself must keep running');
        await call(provider, [
          'exec',
          run.runner.prefix + '-auditor',
          'node',
          '-e',
          "fetch('http://127.0.0.1:8123/trace').then(r=>{if(!r.ok)process.exit(1)})",
        ]);
        const recovered = await (
          await fetch(
            p.archive.origin + '/api/query/get_trace?traceId=' + String(105).padStart(32, '0'),
          )
        ).json();
        assert.ok(recovered.spans.some((s) => s.name === 'Reconnected auditor'));
        await page.locator('#run-state').click();
        await page.getByText('Configuration files', { exact: true }).click();
        await page
          .getByRole('list', { name: 'Configuration files' })
          .getByRole('button', { name: 'modules/core/desk.yml', exact: true })
          .waitFor();
        await page.getByText('Private networks', { exact: true }).click();
        const plan = await page.locator('#plan').innerText();
        assert.ok(plan.includes('storage') && plan.includes('archive'));
        await page.getByRole('button', { name: 'Close details' }).click();
        assert.equal(await frame.getByLabel('Dispatch note').inputValue(), 'unsent operator note');
        result = {
          services: spec.services.length,
          privateNetworks: networks.size,
          collectors: run.runner.collectors.size,
          configurationFiles: run.target.composeFiles.length,
          archivedStartupTraces: exported,
          collectorRecovery: true,
          serviceProcessPreserved: true,
          frontCanResolve: visible,
          correctBrowserResult: true,
          hostPorts: 0,
          elapsedToChecksMs: Math.round(performance.now() - started),
        };
      } finally {
        await context.close();
        await wb.close();
        if (provider && lease) {
          for (const q of [
            ['ps', '-aq'],
            ['network', 'ls', '-q'],
            ['volume', 'ls', '-q'],
            ['image', 'ls', '-q'],
          ])
            assert.equal(
              (await call(provider, [...q, '--filter', 'label=org.tracecode.session=' + lease]))
                .toString()
                .trim(),
              '',
            );
          if (result) result.closedCleanly = true;
        }
      }
      if (!values['cancel-open']) {
        const id = randomUUID(),
          prefix = 'tcstudio-' + randomBytes(9).toString('hex');
        let created = false;
        try {
          for (const suffix of ['-net', '-net-1'])
            await call(provider, [
              'network',
              'create',
              '--internal',
              '--label',
              'org.tracecode.session=' + id,
              prefix + suffix,
            ]);
          await call(
            provider,
            [
              'build',
              '--network',
              'none',
              '--pull=false',
              '--label',
              'org.tracecode.session=' + id,
              '--tag',
              prefix + '-receipt:configured',
              '-',
            ],
            {
              input: Buffer.from('FROM scratch\nLABEL org.tracecode.fixture=cleanup\n'),
              timeout: 60000,
            },
          );
          created = true;
          await removeGuestResources(provider, id);
          assert.equal(
            (
              await call(provider, [
                'network',
                'ls',
                '-q',
                '--filter',
                'label=org.tracecode.session=' + id,
              ])
            )
              .toString()
              .trim(),
            '',
          );
          assert.equal(
            (
              await call(provider, [
                'image',
                'ls',
                '-q',
                '--filter',
                'label=org.tracecode.session=' + id,
              ])
            )
              .toString()
              .trim(),
            '',
          );
          result.reclaimedOrphanNetworks = 2;
          result.reclaimedConfiguredImage = true;
        } finally {
          if (!created || !result?.reclaimedOrphanNetworks) await removeGuestResources(provider, id);
        }
      }
    },
  );
  if (values.out) await fs.writeFile(values.out, JSON.stringify(result, null, 2) + '\n');
  console.log(JSON.stringify(result));
} finally {
  await browser.close();
}
