import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm, readFile } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { setTimeout as wait } from 'node:timers/promises';
import { performance } from 'node:perf_hooks';
import { SourceMonitor } from '../lib/security/source-monitor.js';
import { inventory, securityBrief } from '../lib/security/profile.js';
import { introducedCredentials } from '../lib/security/credentials.js';
import { ChatWorkspace } from '../lib/coding/chat-workspace.js';

const root = await mkdtemp(path.join(os.tmpdir(), 'tracecode-security-assessment-')),
  files = ['panel.css'],
  css = 'button{color:navy}\n';
let monitor,
  last,
  semanticCalls = 0,
  reads = 0;
const ctl = new AbortController();
const desk = new ChatWorkspace({
  project: {
    snapshot: { origin: root },
    security: {
      changed: (f) => monitor.change(f),
      review: () => {
        semanticCalls++;
        return [];
      },
    },
  },
  signal: ctl.signal,
});
async function until(fn) {
  const end = Date.now() + 20000;
  while (!fn()) {
    if (Date.now() > end) throw Error('Scan timed out');
    await wait(15);
  }
}
const percentile = (ns, p) =>
  Number(
    ns.toSorted((a, b) => a - b)[Math.min(ns.length - 1, Math.ceil(ns.length * p) - 1)].toFixed(3),
  );
try {
  for (let i = 0; i < 500; i++) {
    const f = 'module-' + i + '.ts';
    files.push(f);
    await writeFile(path.join(root, f), 'export const number = ' + i + ';\n');
  }
  await writeFile(path.join(root, 'panel.css'), css);
  const scopes = inventory(files),
    packet = { selection: { file: 'panel.css' } };
  monitor = new SourceMonitor(
    root,
    (s) => {
      last = s;
    },
    { interval: 60000, debounce: 20 },
  );
  const beforeScan = performance.now(),
    timings = [],
    overheads = [];
  for (let i = 0; i < 30; i++) {
    const t = performance.now(),
      file = 'panel.css',
      line = await desk.invoke('read_file', { file, lines: 1 });
    await desk.invoke('edit_lines', {
      file,
      base: line.hash,
      edits: [{ first: 1, last: 1, lines: ['button{color:' + (i % 2 ? 'navy' : 'blue') + '}'] }],
    });
    timings.push(performance.now() - t);
  }
  const brief = securityBrief(scopes, packet, 'Change the button color.');
  for (let i = 0; i < 1000; i++) {
    const at = performance.now();
    securityBrief(scopes, packet, 'Change the button color.');
    introducedCredentials(css, 'button{color:blue}\n');
    overheads.push(performance.now() - at);
  }
  await until(
    () => last?.phase === 'watching' && !monitor.running && !monitor.timer && !monitor.dirty.size,
  );
  reads = last.reads;
  const sweepMs = performance.now() - beforeScan;
  await writeFile(path.join(root, 'module-395.ts'), 'export const number = 501;\n');
  await until(() => last.reads > reads);
  const increment = last.reads - reads;
  assert.equal(increment, 1);
  assert.equal(semanticCalls, 0);
  assert.equal(last.total, 0);
  assert.equal(await readFile(path.join(root, 'panel.css'), 'utf8'), css);
  console.log(
    JSON.stringify(
      {
        files: files.length,
        managedStyleEdits: 30,
        styleSemanticJobs: semanticCalls,
        briefCharacters: brief.length,
        styleReviewMedianMs: percentile(overheads, 0.5),
        styleReviewP95Ms: percentile(overheads, 0.95),
        managedReadAndSaveP95Ms: percentile(timings, 0.95),
        elapsedThroughInitialScanAndEditsMs: Math.round(sweepMs),
        filesReadForIndependentEdit: increment,
      },
      null,
      2,
    ),
  );
} finally {
  ctl.abort();
  await desk.close();
  monitor?.close();
  await monitor?.running;
  await rm(root, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 });
}
