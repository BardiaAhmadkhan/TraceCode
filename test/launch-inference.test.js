import test from 'node:test';
import assert from 'node:assert/strict';
import semver from 'semver';
import { dependencyComponents } from '../lib/reasoning/dependency-components.js';
import { versionConflict } from '../lib/reasoning/version-domain.js';
import { resolveNode } from '../lib/studio/versions.js';
import { healthDeadline, waitForService } from '../lib/reasoning/service-readiness.js';
import { layoutSchema } from '../lib/studio/graph.js';
import { composePlan } from '../lib/studio/compose.js';
import { runtimePlan } from '../lib/reasoning/runtime-plan.js';

test('every three-vertex directed graph matches independent transitive-closure and ordering oracles', () => {
  const ids = ['alpha', 'beta', 'gamma'];
  for (let mask = 0; mask < 512; mask++) {
    const edges = [],
      reach = ids.map((_, i) => ids.map((__, j) => i === j));
    for (let i = 0; i < 3; i++)
      for (let j = 0; j < 3; j++)
        if (mask & (1 << (3 * i + j))) {
          edges.push({ from: ids[i], to: ids[j] });
          reach[i][j] = true;
        }
    for (let k = 0; k < 3; k++)
      for (let i = 0; i < 3; i++)
        for (let j = 0; j < 3; j++) reach[i][j] ||= reach[i][k] && reach[k][j];
    const parts = dependencyComponents(ids, edges),
      order = parts.order.flatMap((component) => parts.parts[component]);
    const layout = layoutSchema(
      ids.map((id) => ({ id })),
      edges,
    );
    for (let i = 0; i < 3; i++)
      for (let j = 0; j < 3; j++) {
        const same = parts.parts.some((group) => group.includes(ids[i]) && group.includes(ids[j]));
        assert.equal(same, reach[i][j] && reach[j][i]);
        if (!same && reach[i][j]) {
          assert(order.indexOf(ids[j]) < order.indexOf(ids[i]));
          assert(layout.find((x) => x.id === ids[i]).col > layout.find((x) => x.id === ids[j]).col);
        }
      }
  }
});

test('3375 finite-domain constraint intersections and every reported conflict agree with an independent exhaustive oracle', () => {
  const versions = ['1.0.0', '1.0.1', '1.0.2', '1.0.3'];
  const options = Array.from({ length: 15 }, (_, i) => {
    const mask = i + 1;
    const clause = {
      file: 'declaration-' + mask,
      value: versions.filter((_, j) => mask & (1 << j)).join(' || '),
      mask,
    };
    return { clause, range: new semver.Range(clause.value) };
  });
  for (const a of options)
    for (const b of options)
      for (const c of options) {
        const rows = [a, b, c],
          common = a.clause.mask & b.clause.mask & c.clause.mask;
        const conflict = versionConflict(rows);
        if (common) {
          assert.equal(conflict, null);
          continue;
        }
        assert(conflict?.length);
        assert.equal(
          conflict.reduce((v, r) => v & r.mask, 15),
          0,
        );
        for (let i = 0; i < conflict.length; i++)
          assert(conflict.filter((_, j) => i !== j).reduce((v, r) => v & r.mask, 15) > 0);
      }
});
test('strict boundaries, npm prerelease admission and high fan-out disjunctions retain their semantics', () => {
  const rows = (values) => values.map((value, i) => ({ file: 'file-' + i, value }));
  for (const values of [
    ['>=1.2.3-a <1.2.3', '>1.2.3-a <1.2.3'],
    ['>42.0.18', '<42.0.20'],
  ])
    assert.doesNotThrow(() => resolveNode(rows(values)));
  for (const values of [
    ['>=1.2.3-a <1.2.3', '*'],
    ['>42.0.18', '<42.0.19'],
  ])
    assert.throws(() => resolveNode(rows(values)), /common release/);
  const union = Array.from({ length: 16 }, (_, i) => '=' + (30 + i) + '.0.0').join(' || ');
  assert.equal(resolveNode(rows(Array(12).fill(union))).needsCatalog, true);
  const clauses = rows(['1 || 2', '2 || 3', '1 || 3', '>=0']);
  assert.throws(
    () => resolveNode(clauses),
    (e) => {
      assert.deepEqual(new Set(e.conflict.map((p) => p.file)), new Set(['file-0', 'file-1', 'file-2']));
      return true;
    },
  );
});

test('service readiness follows observed health, successful completion, runtime deadlines and cancellation', async () => {
  const signal = new AbortController().signal;
  let now = 0;
  const io = {
    name: 'orders',
    condition: 'service_healthy',
    signal,
    now: () => now,
    sleep: async (ms) => {
      now += ms;
    },
  };
  await waitForService({
    ...io,
    check: { StartPeriod: 60e9, Interval: 10e9 },
    inspect: () => ({ Status: 'running', Health: { Status: now < 70_000 ? 'starting' : 'healthy' } }),
  });
  assert(now >= 70_000);
  assert.equal(healthDeadline({ StartPeriod: 1e18 }), 300_000);
  await waitForService({
    ...io,
    condition: 'service_completed_successfully',
    inspect: () => ({ Status: 'exited', ExitCode: 0 }),
  });
  await assert.rejects(
    waitForService({ ...io, inspect: () => ({ Status: 'exited', ExitCode: 2 }) }),
    /orders stopped.*exit 2/,
  );
  await assert.rejects(
    waitForService({ ...io, inspect: () => ({ Status: 'running' }) }),
    /health check/,
  );
  await assert.rejects(
    waitForService({ ...io, inspect: () => ({ Status: 'running', Health: { Status: 'unhealthy' } }) }),
    /Last observed state: unhealthy/,
  );
  await assert.rejects(
    waitForService({ ...io, signal: AbortSignal.abort(), inspect: () => assert.fail() }),
    { name: 'AbortError' },
  );
  const composition = composePlan(
    'services:\n  db: {image: "postgres:17"}\n  jobs: {image: "node:24", depends_on: [db]}\n  web: {image: "python:3.12", depends_on: {jobs: {condition: service_completed_successfully}}}\n',
    '',
    new Map(),
  );
  const plan = runtimePlan({ kind: 'Compose application', composition });
  assert.deepEqual(
    plan.services.map((s) => s.stage),
    [1, 2, 3],
  );
  assert.equal(plan.services[2].waitFor[0].condition, 'service_completed_successfully');
  assert.throws(
    () =>
      composePlan(
        'services:\n  a: {image: app, depends_on: [b]}\n  b: {image: app, depends_on: [a]}',
        '',
        '',
      ),
    /a → b → a/,
  );
});
