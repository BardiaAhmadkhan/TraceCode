import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, rm, realpath } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { snapshotProject } from '../lib/studio/snapshot.js';
import { readPlan, answerReadPlan } from '../lib/coding/read-command.js';
import { runInCopy } from '../lib/coding/chat-workspace.js';

const root = await mkdtemp(path.join(os.tmpdir(), 'tracecode-terminal-runtime-'));
const controller = new AbortController(),
  marker = 'cedar-runtime-fixture',
  shared = [];
let snapshot;
try {
  await writeFile(path.join(root, 'notes.txt'), 'first version');
  const signals = 'open [slot]\nclosed\nlast open [slot]';
  await writeFile(path.join(root, 'signals.txt'), signals);
  snapshot = await snapshotProject(root, { stable: true });
  await writeFile(path.join(root, 'notes.txt'), 'working version');
  const script = [
    "const fs=require('node:fs');",
    "console.log('Reviewed '+fs.readFileSync('notes.txt','utf8'));",
    "console.log('Public diagnostic ✓');",
    "console.error('Authorization: Bearer '+process.argv[1]);",
    "console.log('Receipt '+process.argv[1]);",
    "fs.writeFileSync('public.txt','Review complete.');",
    "fs.writeFileSync('private.txt','Cookie: sample='+process.argv[1]);",
  ].join('\n');
  const start = (argv, outputs = []) =>
    runInCopy(snapshot, argv, '', outputs, controller.signal, null, (name, bytes) =>
      shared.push([name, bytes.toString()]),
    );
  const scripts = [];
  for (const term of ['open', 'absent', '[slot]']) {
    for (const tail of ['head -n 1', 'tail -n 2', 'wc -l'])
      scripts.push("grep -Fn '" + term + "' signals.txt | " + tail);
    scripts.push(
      "grep -Fc '" + term + "' signals.txt",
      "grep -Fq '" + term + "' signals.txt || echo missing",
      "grep -F '" + term + "' signals.txt && echo found",
    );
  }
  const reference =
    "const {spawnSync}=require('node:child_process');const suites=JSON.parse(process.argv[1]); console.log(JSON.stringify(suites.map(s=>{const r=spawnSync('/bin/sh',['-c',s],{encoding:'utf8'});return [r.status,r.stdout.replace(/\\n$/,'')];})));";
  const oracle = JSON.parse((await start(['node', '-e', reference, JSON.stringify(scripts)])).output);
  for (const [i, script] of scripts.entries()) {
    const result = await answerReadPlan(readPlan(['sh', '-c', script]), {
      read: () => signals,
      cwd: '',
    });
    assert.deepEqual([result.exitCode, result.output], oracle[i], script);
  }
  const success = await start(
    ['node', '-e', script, marker],
    [{ file: 'public.txt' }, { file: 'private.txt' }],
  );
  assert.equal(success.status, 'completed');
  assert.equal(success.exitCode, 0);
  assert.match(success.output, /Public diagnostic ✓/);
  assert.match(success.output, /Reviewed first version/);
  assert.ok(!JSON.stringify(success).includes(marker));
  assert.deepEqual(shared, [['public.txt', 'Review complete.']]);
  assert.equal(success.withheldOutputs[0].file, 'private.txt');
  const failure = await start([
    'node',
    '-e',
    "console.log('Check ran');console.error('X-API-Key: '+process.argv[1]);process.exitCode=7;",
    marker,
  ]);
  assert.equal(failure.exitCode, 7);
  assert.equal(failure.status, 'failed');
  assert.match(failure.output, /Check ran/);
  assert.ok(!failure.output.includes(marker));
  assert.equal(await readFile(path.join(root, 'notes.txt'), 'utf8'), 'working version');
  assert.equal(existsSync(path.join(root, 'public.txt')), false);
  console.log(
    JSON.stringify({
      shellOracleCases: scripts.length,
      completed: success.exitCode,
      failed: failure.exitCode,
      frozenSource: true,
      protectedStreams: true,
      sharedPublicFile: true,
      heldPrivateText: true,
      hostFilesPreserved: true,
    }),
  );
} finally {
  controller.abort();
  await snapshot?.close();
  if (
    path.dirname(await realpath(root)) === (await realpath(os.tmpdir())) &&
    path.basename(root).startsWith('tracecode-terminal-runtime-')
  )
    await rm(root, { recursive: true, force: true, maxRetries: 5 });
}
