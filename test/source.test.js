import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import { tracecodeJsx } from '../sdk/jsx.js';
import { query } from '../lib/queries.js';
import { memory, field, pack, span, tid, sid } from './fixtures.js';

test('resolves original coordinates from a local map, checks embedded source and detects checkout drift', (t) => {
  const { store, write } = memory(t);
  const content = 'export function cost() {\n  return 99;\n}\n';
  write('src/logic.ts', content);
  write('dist/logic.js', 'function cost(){return 99}');
  write(
    'dist/logic.js.map',
    JSON.stringify({
      version: 3,
      sources: ['../src/logic.ts'],
      sourcesContent: [content],
      names: [],
      mappings: 'AACE',
    }),
  );
  const claim = { file: 'dist/logic.js', line: 1, column: 1, generated: true };
  const ref = store.sources.locate(claim);
  assert.equal(ref.file, 'src/logic.ts');
  assert.equal(ref.line, 2);
  assert.equal(ref.column, 3);
  assert.equal(ref.symbol, 'cost');
  assert.equal(ref.verification, 'map-content');
  assert.ok(store.sources.excerpt(ref).lines.includes('  return 99;'));
  write('src/logic.ts', content.replace('99', '1000'));
  assert.equal(store.sources.excerpt(ref).state, 'changed-since-capture');
  assert.equal(store.sources.locate(claim).verification, 'hash-mismatch');
  assert.equal(store.sources.locate({ ...claim, line: 2 }).verification, 'unmapped');
});

test('bounds source access and distinguishes file-only, unavailable, mismatch and invalid position', (t) => {
  const { store, write } = memory(t);
  write('a.ts', 'const answer = 42;');
  for (const file of ['../outside.js', '.hidden/item.js', 'node_modules/pkg/index.js', 'settings.env'])
    assert.equal(store.sources.locate({ file, line: 1 }), null);
  assert.equal(store.sources.locate({ file: 'missing.ts', line: 1 }).verification, 'unavailable');
  assert.equal(store.sources.locate({ file: 'a.ts' }).verification, 'file-only');
  assert.equal(store.sources.locate({ file: 'a.ts', line: 5 }).verification, 'invalid-position');
  assert.equal(
    store.sources.excerpt(store.sources.locate({ file: 'a.ts', line: 1, expectedHash: '0'.repeat(64) }))
      .lines,
    undefined,
  );
});

test('JSX instrumentation preserves authored attributes and records real component, source hash and coordinates', (t) => {
  const { root } = memory(t);
  const text =
    'const Action = () => (\n  <button data-tracecode-feature="run" data-tracecode-symbol="Override"><span>Run</span></button>\n);';
  const out = ts.transpileModule(text, {
    fileName: path.join(root, 'Action.tsx'),
    compilerOptions: { jsx: ts.JsxEmit.React, jsxFactory: 'h', target: ts.ScriptTarget.ESNext },
    transformers: { before: [tracecodeJsx({ root })] },
  }).outputText;
  const view = runInNewContext(out + '\nAction()', {
    h: (tag, props, ...children) => ({ tag, props, children }),
  });
  assert.equal(view.props['data-tracecode-file'], 'Action.tsx');
  assert.equal(view.props['data-tracecode-symbol'], 'Override');
  assert.equal(view.props['data-tracecode-line'], '2');
  assert.equal(view.props['data-tracecode-feature'], 'run');
  assert.equal(view.children[0].props['data-tracecode-symbol'], 'Action');
  assert.equal(view.props['data-tracecode-hash'], createHash('sha256').update(text).digest('hex'));
});

test('context honors serialized budgets, deduplicates excerpts, prioritizes terminal errors, and reports omissions', (t) => {
  const { store, write } = memory(t);
  write('logic.js', 'function calculate() {\n  return 42;\n}');
  const at = [field('code.file.path', 'logic.js'), field('code.line.number', 2)];
  store.ingest(
    pack(
      Array.from({ length: 64 }, (_, i) =>
        span(i + 1, {
          parentSpanId: i ? sid(1) : '',
          attributes: i ? at : [...at, field('tracecode.feature', 'shipping.quote')],
          status: { code: [0, 63].includes(i) ? 2 : 1 },
        }),
      ),
    ),
  );
  for (const budget of [1200, 4000, 8000, 48000]) {
    const packet = query('get_context', store, { traceId: tid(1), maxChars: budget });
    assert.ok(JSON.stringify(packet).length <= budget);
    assert.equal(packet.spans[0].id, sid(64));
    assert.equal(packet.spanCount, packet.omittedSpans + packet.spans.length);
    assert.ok(packet.spans.filter((s) => s.excerpt?.lines).length <= 1);
  }
  assert.ok(query('get_context', store, { traceId: tid(1), maxChars: 1200 }).omittedSpans > 0);
});
