import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { gzipSync } from 'node:zlib';
import { entry } from '../lib/studio/archive.js';
import { Studio } from '../lib/studio/manager.js';

// A harmless local package writes a marker during installation. Both scripts must
// see the isolated loopback interface and the restored project source.
const root = await mkdtemp(path.join(os.tmpdir(), 'tracecode-install-proof-'));
const s = new Studio('http://127.0.0.1:4301');
try {
  const parts = [];
  for (const [f, body] of Object.entries({
    'package.json': JSON.stringify({ name: 'fixture-library', version: '1.0.0', main: 'index.js' }),
    'index.js': 'module.exports=17;',
  })) {
    for await (const data of entry('package/' + f, Buffer.from(body), 0o644)) parts.push(data);
  }
  parts.push(Buffer.alloc(1024));
  for (const pin of process.argv.slice(2).length
    ? process.argv.slice(2)
    : ['npm', 'pnpm@9.15.9', 'yarn@1.22.22', 'yarn@4.9.2']) {
    const dir = path.join(root, pin.replace('@', '-'));
    await mkdir(dir);
    await writeFile(path.join(dir, 'fixture.tgz'), gzipSync(Buffer.concat(parts)));
    await writeFile(
      path.join(dir, 'package.json'),
      JSON.stringify({
        name: 'isolated-lifecycle',
        version: '1.0.0',
        private: true,
        ...(pin !== 'npm' && { packageManager: pin }),
        scripts: { postinstall: 'node setup.cjs', start: 'node main.cjs' },
        dependencies: { 'fixture-library': 'file:./fixture.tgz' },
      }),
    );
    await writeFile(
      path.join(dir, 'setup.cjs'),
      "const fs=require('node:fs'),os=require('node:os');if(Object.values(os.networkInterfaces()).flat().some(n=>!n.internal))throw Error('Expected loopback');fs.writeFileSync('ready.txt','offline');",
    );
    await writeFile(
      path.join(dir, 'main.cjs'),
      "console.log('receipt '+require('node:fs').readFileSync('ready.txt','utf8')+' '+require('fixture-library'));",
    );
    await s.open(dir);
    const r = s.current.run;
    await r.job;
    const deadline = Date.now() + 20000;
    while (!['failed', 'completed'].includes(r.status) && Date.now() < deadline)
      await new Promise((d) => setTimeout(d, 125));
    assert.equal(r.status, 'completed', (r.error || '') + '\n' + r.output);
    assert.match(r.output, /receipt offline 17/);
    assert.ok(
      r.security.checks.some(
        (c) => c.subject === 'offline lifecycle and build output' && c.status === 'passed',
      ),
    );
    console.log(pin + ' ran its project lifecycle offline and scanned the resulting build.');
  }
} finally {
  await s.close();
  await rm(root, { recursive: true, force: true, maxRetries: 4 });
}
