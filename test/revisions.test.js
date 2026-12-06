import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { startWorkbench } from '../lib/server.js';
import { remoteQuery } from '../lib/queries.js';
import { createNodeTracer } from '../sdk/node.js';
import { workspace } from './fixtures.js';

test('executing two source revisions shows the added path and withholds stale baseline source', async (t) => {
  const { root, write } = workspace(t);
  const app = await startWorkbench({ root, db: ':memory:', port: 0 });
  t.after(() => app.close());
  async function execute(version, implementation) {
    write(
      'pricing.mjs',
      'export function price(tracer) {\n  return tracer.span({name:"Quote",feature:"order.quote"},async ctx => {\n' +
        implementation +
        '\n    return ctx.traceId;\n  });\n}\n',
    );
    const moduleUrl = pathToFileURL(path.join(root, 'pricing.mjs'));
    moduleUrl.searchParams.set('rev', version);
    const { price } = await import(moduleUrl);
    const tracer = createNodeTracer({
      service: 'pricing',
      version,
      root,
      endpoint: app.origin + '/v1/traces',
    });
    const traceId = await price(tracer);
    await tracer.flush();
    return traceId;
  }
  const before = await execute('1.0.0', '    await tracer.span({name:"Read tariff"},() => 850);');
  const after = await execute(
    '1.1.0',
    '    const cents = await tracer.span({name:"Read tariff"},() => 850);\n    await tracer.span({name:"Round total"},() => Math.round(cents));',
  );
  const diff = await remoteQuery(app.origin, 'compare_traces', { before, after });
  assert.deepEqual(
    diff.added.map((p) => p.path),
    [['Quote', 'Round total']],
  );
  assert.deepEqual(diff.versions, {
    before: [{ service: 'pricing', version: '1.0.0' }],
    after: [{ service: 'pricing', version: '1.1.0' }],
  });
  for (const [id, state] of [
    [before, 'changed-since-capture'],
    [after, 'workspace-at-ingest'],
  ]) {
    const result = await remoteQuery(app.origin, 'get_trace', { traceId: id });
    const source = await remoteQuery(app.origin, 'get_source', {
      traceId: id,
      spanId: result.roots[0],
    });
    assert.equal(source.excerpt.state, state);
    assert.equal(Boolean(source.excerpt.lines), id === after);
  }
});
