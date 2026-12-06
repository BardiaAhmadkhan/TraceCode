import test from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'vite';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { TraceMap, originalPositionFor } from '@jridgewell/trace-mapping';
import { tracecode } from '../sdk/vite.js';

test('Vite emits real JSX metadata only when selected for a build and composes an original source map', async () => {
  const root = fileURLToPath(new URL('./vite-app/', import.meta.url));
  const source = readFileSync(new URL('./vite-app/main.tsx', import.meta.url), 'utf8');
  const hash = createHash('sha256').update(source).digest('hex');
  for (const includeBuild of [false, true]) {
    const result = await build({
      root,
      configFile: false,
      logLevel: 'silent',
      plugins: [tracecode({ includeBuild })],
      build: { write: false, minify: false, sourcemap: true },
    });
    const output = result.output.find((file) => file.type === 'chunk' && file.isEntry);
    assert.equal(output.code.includes(hash), includeBuild);
    const index = output.code.indexOf('counter.save');
    assert.ok(index >= 0);
    const prefix = output.code.slice(0, index).split('\n');
    const found = originalPositionFor(new TraceMap(output.map), {
      line: prefix.length,
      column: prefix.at(-1).length,
    });
    assert.match(found.source, /main\.tsx$/);
    assert.match(source.split(/\r?\n/)[found.line - 1], /counter\.save/);
  }
});
