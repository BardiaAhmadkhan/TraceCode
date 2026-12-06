import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { ChatWorkspace } from '../lib/coding/chat-workspace.js';
import { ConsentBook } from '../lib/coding/consent.js';
import { orbitCheck } from './verification-examples.js';
const root = await mkdtemp(path.join(os.tmpdir(), 'tracecode-verifier-test-'));
const controller = new AbortController(),
  events = [];
const desk = new ChatWorkspace({
  project: { snapshot: { origin: root } },
  signal: controller.signal,
  gate: new ConsentBook(controller.signal, (e) => events.push(e)),
  run() {
    throw Error('Ordinary command execution was reached');
  },
});
const original = await readFile(new URL('../examples/studio/orbit/game.js', import.meta.url), 'utf8');
try {
  await writeFile(path.join(root, 'original.js'), original);
  await writeFile(path.join(root, 'game.js'), original.replace('#ecdba0', '#aaddff'));
  const cwd = () =>
    desk.invoke('run_command', {
      argv: ['sh', '-c', 'which chromium || true; command -v node; node --version'],
    });
  const paths = await cwd();
  assert.equal(paths.exitCode, 0);
  assert.match(paths.output, /\/node\nv24\.12\.0/);
  const tools = await desk.invoke('inspect_tools', { names: ['node', 'chromium'] });
  assert.ok(tools.tools.find((t) => t.name === 'node').paths.length);
  const applied = await desk.invoke('run_command', { argv: ['node', '-e', orbitCheck] });
  assert.equal(applied.status, 'completed', JSON.stringify(applied));
  assert.match(applied.output, /24 matching advances, 25 matching probe positions/);
  await writeFile(path.join(root, 'game.js'), original.replace('Math.PI / 6', 'Math.PI / 4'));
  const negative = await desk.invoke('verify_javascript', { code: orbitCheck });
  assert.equal(negative.status, 'failed');
  await writeFile(path.join(root, 'package.json'), JSON.stringify({ type: 'module' }));
  await writeFile(path.join(root, 'syntax.js'), 'export const value=2;');
  assert.equal(
    (await desk.invoke('run_command', { argv: ['node', '--check', 'syntax.js'] })).status,
    'completed',
  );
  await writeFile(path.join(root, 'syntax.js'), 'const value = ;');
  assert.equal(
    (await desk.invoke('run_command', { argv: ['node', '--check', 'syntax.js'] })).status,
    'failed',
  );
  if (process.env.TRACECODE_METADATA_IMAGE) {
    const { inspectTools } = await import('../lib/coding/inspection-runtime.js');
    const observed = await inspectTools(
      ['sh', 'chromium'],
      process.env.TRACECODE_METADATA_IMAGE,
      controller.signal,
    );
    assert.equal(observed.basis, 'stopped-image metadata');
    assert.ok(observed.tools[0].paths.includes('/bin/sh'));
    assert.deepEqual(observed.tools[1].paths, []);
    console.log(JSON.stringify(observed));
  }
  const timed = await desk.invoke('verify_javascript', {
    code: 'console.log("starting"); while(true) {}',
  });
  assert.equal(timed.status, 'failed');
  assert.match(timed.output, /timed out/);
  assert.equal(events.length, 0);
  const held = await desk.invoke('run_command', {
    argv: ['node', '-e', "require('node:fs').writeFileSync('fixture-output.txt','sample')"],
  });
  assert.equal(held.status, 'explanation_required');
  assert.match(held.assessment.action, /Write|Change/);
  await assert.rejects(readFile(path.join(root, 'fixture-output.txt'), 'utf8'), { code: 'ENOENT' });
  console.log(
    JSON.stringify({
      tools,
      lookup: paths.output,
      orbit: applied.output,
      changedBehavior: negative.status,
      timeLimit: timed.status,
      quietOperations: 7,
      dialogs: events.length,
      writeHeld: held.assessment.action,
    }),
  );
} finally {
  controller.abort();
  await desk.close();
  await rm(root, { recursive: true, force: true });
}
