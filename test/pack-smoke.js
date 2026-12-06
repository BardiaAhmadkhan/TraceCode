import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { once } from 'node:events';

const project = fileURLToPath(new URL('../', import.meta.url));
const scratch = mkdtempSync(path.join(tmpdir(), 'tracecode-package-')),
  consumer = path.join(scratch, 'consumer');
const npm = process.env.npm_execpath;
if (!npm) throw new Error('Run package verification through npm run test:package.');
let child;
try {
  mkdirSync(consumer);
  writeFileSync(
    path.join(consumer, 'package.json'),
    JSON.stringify({ name: 'tracecode-consumer', private: true, type: 'module' }),
  );
  const packed = JSON.parse(
    execFileSync(process.execPath, [npm, 'pack', '--json', '--pack-destination', scratch], {
      cwd: project,
      encoding: 'utf8',
    }),
  )[0];
  const paths = packed.files.map((f) => f.path);
  for (const item of [
    'bin/tracecode.js',
    'TraceCode.cmd',
    'desktop/posix/main.cjs',
    'desktop/tooling/package-lock.json',
    'desktop/verify-macos.py',
    'sdk/vite.js',
    'sdk/browser.d.ts',
    'web/index.html',
    'web/route.js',
    'web/overview.js',
    'web/investigation.js',
    'web/span-links.js',
    'web/evidence-paths.js',
    'lib/reasoning/source-evidence.js',
    'lib/reasoning/check-plan.js',
    'lib/reasoning/observations.js',
    'lib/reasoning/outcomes.js',
    'lib/reasoning/change-sites.js',
    'lib/reasoning/project-context.js',
    'docs/project-reasoning.md',
    'web/studio/index.html',
    'web/studio/schema.js',
    'web/studio/reply-wait.js',
    'web/studio/recent-requests.js',
    'web/studio/evidence-navigation.js',
    'web/studio/edit-map.js',
    'web/studio/style-palette.js',
    'lib/coding/edit-map.js',
    'lib/coding/verification-guest.cjs',
    'lib/coding/inspection-runtime.js',
    'lib/coding/verification-plan.js',
    'lib/coding/read-command.js',
    'lib/coding/text-inspection.js',
    'lib/coding/transfer-review.js',
    'lib/security/terminal-text.js',
    'docs/terminal-commands.md',
    'web/studio/orbital-survey.png',
    'lib/studio/file-search.js',
    'lib/studio/windows/ProjectFolderDialog.cs',
    'lib/studio/windows/choose-folder.ps1',
    'lib/coding/task-worker.js',
    'lib/coding/style-source.js',
    'lib/coding/reference-image.js',
    'lib/coding/answers.js',
    'lib/coding/version-worker.js',
    'lib/coding/versions.js',
    'lib/coding/evidence-budget.js',
    'lib/coding/execution-evidence.js',
    'lib/coding/performance-evidence.js',
    'lib/elapsed-exposure.js',
    'lib/schedule-replay.js',
    'lib/coding/workflow-summary.js',
    'lib/otlp-wire.js',
    'lib/studio/telemetry-paths.js',
    'lib/coding/restore-working.js',
    'lib/studio/guest/flet-picker.js',
    'lib/studio/guest/duckdb-service.py',
    'lib/studio/guest/compare.js',
    'web/studio/session-outcome.js',
    'lib/coding/recording-match.js',
    'lib/coding/request-language.js',
    'lib/coding/wording-search.js',
    'lib/coding/source-windows.js',
    'lib/coding/wording-control.js',
    'lib/coding/turn-hooks.js',
    'bin/codex-turn.js',
    'web/studio/version-history.js',
    'web/studio/preview-picker.js',
    'web/studio/source-explorer.js',
    'web/studio/source-library.js',
    'web/studio/source-reader.js',
    'web/studio/source-library.css',
    'web/studio/file-visual.js',
    'lib/studio/source-outline.js',
    'lib/coding/whole-file.js',
    'lib/coding/selected-visuals.js',
    'docs/source-workspace.md',
    'web/studio/workflow-recorder.js',
    'lib/studio/workflow.js',
    'lib/studio/python-inventory.js',
    'lib/studio/launch-scan.js',
    'lib/studio/package-advisories.js',
    'lib/studio/python-wheels.js',
    'lib/studio/guest/python-probe.py',
    'lib/studio/script-projects.js',
    'lib/studio/preview-events.js',
    'web/studio/preview-events.js',
    'lib/studio/flet-assets.js',
    'web/studio/media-viewer.js',
    'lib/studio/guest/picker.js',
    'lib/studio/source-media.js',
    'lib/studio/media-copies.js',
    'lib/studio/windows/preview-media.ps1',
    'web/studio/assistant-desk.js',
    'web/studio/chat-view.js',
    'web/studio/conversation.css',
    'lib/coding/chat-client.js',
    'lib/coding/chat-tools.js',
    'lib/coding/command-effects.js',
    'lib/coding/command-arguments.js',
    'lib/coding/edit-retention.js',
    'lib/coding/line-edits.js',
    'lib/coding/line-alignment.js',
    'lib/coding/working-search.js',
    'lib/coding/literal-search.js',
    'lib/coding/search-worker.js',
    'lib/coding/source-witnesses.js',
    'lib/coding/source-links.js',
    'lib/coding/match-edit.js',
    'lib/coding/project-path.js',
    'lib/security/credentials.js',
    'lib/security/rules.js',
    'lib/security/code-review.js',
    'lib/security/auth-values.js',
    'lib/security/auth-analysis.js',
    'lib/security/auth-policy.js',
    'lib/security/auth-python.js',
    'lib/security/python-bindings.js',
    'lib/security/auth-typescript.js',
    'lib/security/edit-review.js',
    'lib/security/edit-review-worker.js',
    'lib/security/input-flow.js',
    'lib/security/python-flow.js',
    'lib/security/profile.js',
    'lib/security/declarations.js',
    'lib/security/source-monitor.js',
    'lib/security/project-security.js',
    'lib/security/tracked-config.js',
    'lib/security/security-worker.js',
    'web/studio/security-review.js',
    'lib/coding/consent.js',
    'bin/chat-mcp.js',
    'bin/desktop-sidecar.js',
    'bin/selection-mcp.js',
    'lib/coding/selection-trails.js',
    'lib/coding/renamed-owners.js',
    'lib/coding/authored-labels.js',
    'web/studio/coding.js',
    'web/studio/call-settings.js',
    'web/studio/change-review.js',
    'lib/coding/review-worker.js',
    'lib/studio/reader-marks.js',
    'desktop/Build.ps1',
    'desktop/TraceCode.cs',
    'desktop/TraceCode.ico',
    'docs/coding-desktop.md',
    'lib/studio/guest/probe.cjs',
    'lib/studio/guest/bridge.cjs',
    'lib/studio/graph-worker.js',
    'lib/studio/database-worker.js',
    'examples/studio/warehouse/schema.sql',
    'examples/studio/parcel-counter/.nvmrc',
    'docs/project-studio.md',
    'lib/discovery.js',
    'examples/dispatch-batch/batch.js',
    'docs/trace-discovery.md',
    'lib/analysis-worker.js',
    'lib/source-index.js',
    'sdk/syntax-name.js',
    'examples/pricing/latency.js',
    'web/fonts/Barlow-Condensed-LICENSE.txt',
    'web/fonts/Instrument-Sans-LICENSE.txt',
    'web/fonts/IBM-Plex-Mono-LICENSE.txt',
    'examples/dispatch/panel.tsx',
    'LICENSE',
    'docs/agents.md',
  ])
    assert.ok(paths.includes(item), item);
  assert.ok(
    paths.every(
      (p) =>
        !p.split('/').includes('node_modules') &&
        !p.startsWith('output/') &&
        !p.startsWith('.tracecode/') &&
        !p.startsWith('test/'),
    ),
  );
  execFileSync(
    process.execPath,
    [npm, 'install', '--omit=dev', '--no-audit', '--no-fund', path.join(scratch, packed.filename)],
    { cwd: consumer, stdio: 'pipe' },
  );
  const lib = path.join(consumer, 'node_modules', 'tracecode-workbench'),
    command = path.join(lib, 'bin', 'tracecode.js');
  const imported = execFileSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      "const entries=['browser','node','jsx','vite'];for(const e of entries){const mod=await import('tracecode-workbench/'+e);console.log(e,Object.keys(mod).join(','));}",
    ],
    { cwd: consumer, encoding: 'utf8' },
  );
  assert.match(imported, /mountInspector/);
  assert.match(imported, /createNodeTracer/);
  assert.match(imported, /tracecodeJsx/);
  child = spawn(process.execPath, [command, 'demo', '--port', '0', '--scenario', 'latency'], {
    cwd: consumer,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const { origin, traceId } = await new Promise((resolve, reject) => {
    let output = '';
    let errors = '';
    const timer = setTimeout(() => reject(new Error('Packaged CLI timed out: ' + errors)), 15000);
    child.stderr.on('data', (chunk) => {
      errors = (errors + chunk).slice(-1000);
    });
    child.stdout.on('data', (chunk) => {
      output += chunk;
      const match =
        /Latency investigation\s+(http:\/\/127\.0\.0\.1:\d+)\/#trace=([a-f0-9]{32})&view=compare/.exec(
          output,
        );
      if (match) {
        clearTimeout(timer);
        resolve({ origin: match[1], traceId: match[2] });
      }
    });
    child.once('error', (e) => {
      clearTimeout(timer);
      reject(e);
    });
    child.once('exit', (code) => {
      clearTimeout(timer);
      reject(new Error('CLI exited with code ' + code + ' ' + errors));
    });
  });
  assert.equal((await fetch(origin + '/health')).status, 200);
  assert.equal((await fetch(origin + '/studio')).status, 200);
  const opened = await fetch(origin + '/studio-api/example', {
    method: 'POST',
    headers: { origin, 'content-type': 'application/json', 'x-tracecode-studio': '1' },
    body: JSON.stringify({ name: 'warehouse' }),
  }).then((r) => r.json());
  assert.ok(opened.project?.id);
  let studioStatus;
  for (let i = 0; i < 100; i++) {
    studioStatus = await fetch(origin + '/studio-api/state').then((r) => r.json());
    if (['running', 'failed'].includes(studioStatus.run?.status)) break;
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.equal(studioStatus.run?.status, 'running', studioStatus.run?.error);
  const catalog = await fetch(origin + '/studio-api/schema?project=' + opened.project.id).then((r) =>
    r.json(),
  );
  assert.equal(catalog.tables.length, 5);
  assert.equal(catalog.edges.length, 4);
  assert.equal(catalog.layout.nodes.length, 5);
  const closed = await fetch(origin + '/studio-api/close', {
    method: 'POST',
    headers: { origin, 'content-type': 'application/json', 'x-tracecode-studio': '1' },
    body: JSON.stringify({ project: opened.project.id }),
  });
  assert.equal((await closed.json()).project, null);
  for (const name of ['barlow-condensed', 'instrument-sans', 'plex-mono']) {
    const font = await fetch(origin + '/fonts/' + name + '.woff2');
    assert.equal(font.headers.get('content-type'), 'font/woff2');
    assert.equal(
      Buffer.from(await font.arrayBuffer())
        .subarray(0, 4)
        .toString(),
      'wOF2',
    );
  }
  assert.match(await (await fetch(origin + '/demo/panel.js')).text(), /data-tracecode-hash/);
  const quote = await fetch(origin + '/demo/api/quote', { method: 'POST' });
  assert.equal(quote.status, 200);
  const tools = execFileSync(
    process.execPath,
    [command, 'query', 'get_graph', '--url', origin, '--format', 'mermaid'],
    { cwd: consumer, encoding: 'utf8' },
  );
  assert.match(tools, /flowchart LR/);
  // Exercise the installed worker entry point, including a cold start outside the source tree.
  for (let i = 1; i <= 4; i++) {
    const trace = i.toString(16).padStart(32, '0');
    const spans = Array.from({ length: 1024 }, (_, j) => ({
      traceId: trace,
      spanId: (j + 1).toString(16).padStart(16, '0'),
      name: 'Package verification',
      startTimeUnixNano: '1',
      endTimeUnixNano: '2',
    }));
    const receipt = await fetch(origin + '/v1/traces', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ resourceSpans: [{ scopeSpans: [{ spans }] }] }),
    });
    assert.equal(receipt.status, 200);
    assert.deepEqual(await receipt.json(), {});
  }
  const cli = (name, extra) =>
    JSON.parse(
      execFileSync(
        process.execPath,
        [command, 'query', name, '--traceId', traceId, '--url', origin, ...extra],
        { cwd: consumer, encoding: 'utf8' },
      ),
    );
  const inquiry = cli('investigate_trace', []);
  const batchModule = await import(
    new URL('./examples/dispatch-batch/batch.js', pathToFileURL(lib + path.sep))
  );
  const batch = await batchModule.recordBatchExample(origin, lib);
  const invoke = (name, args) =>
    JSON.parse(
      execFileSync(process.execPath, [command, 'query', name, '--url', origin, ...args], {
        cwd: consumer,
        encoding: 'utf8',
      }),
    );
  const matched = invoke('search_spans', [
    '--service',
    'parcel-worker',
    '--httpStatus',
    '503',
    '--status',
    'error',
  ]);
  assert.equal(matched.spans[0].spanId, batch.spanId);
  const linked = invoke('get_span_links', ['--traceId', batch.traceId, '--spanId', batch.spanId]);
  assert.equal(linked.links.length, 2);
  assert.ok(linked.links.every((l) => l.availability === 'retained'));
  const [publish] = batch.producers;
  const work = invoke('get_linked_execution', [
    '--traceId',
    publish.traceId,
    '--spanId',
    publish.spanId,
  ]);
  assert.equal(work.workers[0].scope, 'boundary');
  assert.ok(work.workers[0].reasons.includes('consumer reported 2 messages'));
  assert.equal(work.otherReferences, 1);
  const hit = inquiry.findings.find(
    (f) => f.kind === 'latency_increase' && f.operation === 'Lookup shipping tariff',
  );
  assert.equal(inquiry.history.referenceRuns, 12);
  assert.equal(hit.anchor.source.file, 'examples/pricing/latency.js');
  const { source } = cli('get_source', ['--spanId', hit.anchor.spanId]);
  const proof = invoke('explain_source', [
    '--file',
    source.file,
    '--line',
    String(source.line),
    '--sourceHash',
    source.captureHash,
  ]);
  assert.ok(
    proof.actions.some((a) =>
      a.paths.some(
        (p) =>
          p.line === source.line &&
          p.nodes.some((i) => proof.operations[i].spanId === hit.anchor.spanId),
      ),
    ),
  );
  const context = cli('get_context', ['--spanId', hit.anchor.spanId, '--maxChars', '2000']);
  assert.equal(context.spans[0].id, hit.anchor.spanId);
  assert.ok(JSON.stringify(context).length <= 2000);
  console.log(
    'Clean production install verified: ' +
      paths.length +
      ' packaged files, four SDK entry points, CLI, workbench, Studio SQL catalog and graph, latency and linked batch examples, and read-only analysis worker.',
  );
  console.log(
    'Verified package SHA256 ' +
      createHash('sha256')
        .update(readFileSync(path.join(scratch, packed.filename)))
        .digest('hex'),
  );
} finally {
  if (child && child.exitCode == null && child.signalCode == null) {
    const exited = once(child, 'exit');
    child.kill();
    await exited;
  }
  if (
    path.dirname(realpathSync(scratch)) === realpathSync(tmpdir()) &&
    path.basename(scratch).startsWith('tracecode-package-')
  )
    rmSync(scratch, { recursive: true, force: true, maxRetries: 3, retryDelay: 150 });
}
