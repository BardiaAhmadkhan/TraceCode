import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFile } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, realpath, readFile, rm } from 'node:fs/promises';
import { parsers } from 'prettier/plugins/markdown';
import { workspace } from './fixtures.js';
import { snapshotProject } from '../lib/studio/snapshot.js';
import { planProject, preferredTargets } from '../lib/studio/planner.js';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { checkDocumentation, queryHelp } from '../docs/tools/check-docs.mjs';
import { queries } from '../lib/queries.js';

const run = promisify(execFile),
  cli = fileURLToPath(new URL('../bin/tracecode.js', import.meta.url));
test('source technical documentation matches the public SDK, archive inputs, CLI and local references', async () => {
  await checkDocumentation();
});

test(
  'the documented batch investigation works through the real CLI and HTTP archive',
  { timeout: 60000 },
  async () => {
    const scratch = await mkdtemp(path.join(os.tmpdir(), 'tracecode-docs-test-'));
    const child = spawn(
      process.execPath,
      [
        cli,
        'demo',
        '--scenario',
        'batch',
        '--port',
        '0',
        '--db',
        path.join(scratch, 'archive.sqlite'),
        '--max-traces',
        '23',
      ],
      { cwd: scratch, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] },
    );
    const exited = once(child, 'close').catch(() => {});
    let timer;
    try {
      const origin = await new Promise((resolve, reject) => {
        let out = '',
          diagnostic = '';
        child.stderr.on('data', (b) => {
          diagnostic = (diagnostic + b).slice(-4096);
        });
        child.stdout.on('data', (b) => {
          out = (out + b).slice(-8192);
          const match = out.match(/Batch delivery\s+(http:\/\/127\.0\.0\.1:\d+)\/#trace=/);
          if (match) resolve(match[1]);
        });
        child.once('error', reject);
        child.once('close', (code) => reject(Error('Demo exited ' + code + ' ' + diagnostic)));
        timer = setTimeout(
          () => reject(Error('Timed out waiting for the batch example. ' + diagnostic)),
          30000,
        );
      });
      clearTimeout(timer);
      const argsFor = (args) => Object.entries(args).flatMap(([k, v]) => ['--' + k, String(v)]);
      const query = async (name, args = {}) =>
        JSON.parse(
          (
            await run(process.execPath, [cli, 'query', name, '--url', origin, ...argsFor(args)], {
              cwd: scratch,
              windowsHide: true,
              timeout: 10000,
            })
          ).stdout,
        );
      const http = async (suffix) => {
        const response = await fetch(origin + suffix);
        assert.equal(response.status, 200, suffix);
        return response.json();
      };
      assert.deepEqual(await http('/health'), { status: 'ok' });
      const info = await http('/api/info');
      assert.equal(info.maxTraces, 23);
      assert.equal(info.demo, true);
      const filter = { service: 'parcel-worker', httpStatus: 503, status: 'error', limit: 1 };
      const matched = await query('search_spans', filter);
      assert.deepEqual(matched, await http('/api/query/search_spans?' + new URLSearchParams(filter)));
      const { traceId, spanId } = matched.spans[0];
      const source = await query('get_source', { traceId, spanId });
      assert.equal(source.source.file, 'examples/dispatch-batch/batch.js');
      const links = await query('get_span_links', { traceId, spanId });
      assert.equal(links.links.length, 2);
      const producer = links.links[0];
      const work = await query('get_linked_execution', {
        traceId: producer.traceId,
        spanId: producer.spanId,
      });
      assert.equal(work.workers[0].scope, 'boundary');
      const timing = { traceId, timingSpanId: spanId };
      assert.equal(
        (await http('/api/query/investigate_trace?' + new URLSearchParams(timing))).timingSpanId,
        spanId,
      );
      if (queryHelp().flags.has('--timingSpanId'))
        assert.equal((await query('investigate_trace', timing)).timingSpanId, spanId);
      assert.equal((await fetch(origin + '/api/query/search_spans?limit=1')).status, 400);
      assert.equal(
        (await fetch(origin + '/api/query/get_context?traceId=' + traceId + '&maxChars=100')).status,
        400,
      );
      // A field listed as HTTP/MCP-only in the reference must really be rejected by this CLI.
      const advertised = queryHelp().flags;
      for (const [name, spec] of Object.entries(queries))
        for (const field of Object.keys(spec.shape)) {
          if (!advertised.has('--' + field))
            await assert.rejects(query(name, { traceId, [field]: spanId }), (e) =>
              e.stderr.includes("Unknown option '--" + field + "'"),
            );
        }
    } finally {
      clearTimeout(timer);
      if (child.exitCode === null && child.signalCode === null) child.kill();
      await exited;
      if (
        path.dirname(await realpath(scratch)) === (await realpath(os.tmpdir())) &&
        path.basename(scratch).startsWith('tracecode-docs-test-')
      )
        await rm(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 });
    }
  },
);

test('the documented launcher recipe wins over a sibling database and preserves the declared OCI arguments', async (t) => {
  const manual = await readFile(new URL('../docs/project-studio.md', import.meta.url), 'utf8');
  const { children } = await parsers.markdown.parse(manual, { parser: 'markdown' });
  const section = children.findIndex(
    (n) => n.type === 'heading' && n.children.some((c) => c.value === 'Project-authored launcher'),
  );
  assert(section >= 0);
  const example = children.slice(section + 1).find((n) => n.type === 'code' && n.lang === 'json');
  assert(example, 'The launcher reference must contain a complete recipe');
  const recipe = JSON.parse(example.value),
    files = workspace(t);
  files.write('inventory.sql', 'CREATE TABLE stock (id INTEGER PRIMARY KEY);');
  files.write('services/pricing/tracecode.project.json', example.value);
  const capture = await snapshotProject(files.root);
  try {
    const targets = await planProject(capture);
    const choices = preferredTargets(targets);
    assert.equal(choices.length, 1);
    const [target] = choices;
    assert.equal(target.entry, 'services/pricing/tracecode.project.json');
    assert.equal(target.adapter, 'oci');
    assert.ok(!target.blocked);
    for (const key of ['image', 'view', 'port', 'install', 'build', 'run'])
      assert.deepEqual(target[key], recipe[key], key);
    assert.equal(target.nodeProbe, recipe.instrumentation === 'node');
    assert.ok(targets.some((x) => x.view === 'database'));
  } finally {
    await capture.close();
  }
});
