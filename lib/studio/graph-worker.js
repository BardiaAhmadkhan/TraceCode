import { parentPort, workerData } from 'node:worker_threads';
import ELK from 'elkjs/lib/elk.bundled.js';
import { layoutSchema } from './graph.js';

const { tables, edges, focus, direction } = workerData,
  all = tables.length <= 95 && edges.length <= 320;
const start = focus ?? tables[0]?.id,
  near = new Set(start === undefined ? [] : [start]);
if (!all)
  for (const e of edges) {
    if (near.size >= 95) break;
    if (e.from === start) near.add(e.to);
    if (e.to === start) near.add(e.from);
  }
const visible = all ? tables : tables.filter((t) => near.has(t.id)),
  index = new Map(visible.map((t, i) => [t.id, 'n' + i]));
const subset = edges
  .map((e, i) => ({ ...e, i }))
  .filter((e) => index.has(e.from) && index.has(e.to))
  .slice(0, 320);
const cyclic = new Map(layoutSchema(visible, subset).map((n) => [n.id, n.cycle]));
const g = await new ELK().layout({
  id: 'schema',
  layoutOptions: {
    'elk.algorithm': 'layered',
    'elk.direction': direction,
    'elk.edgeRouting': 'ORTHOGONAL',
    'elk.padding': '[top=18,left=18,bottom=18,right=18]',
    'elk.layered.spacing.nodeNodeBetweenLayers': '50',
    'elk.spacing.nodeNode': '24',
    'elk.layered.crossingMinimization.strategy': 'LAYER_SWEEP',
    'elk.randomSeed': '1',
  },
  children: visible.map((t) => ({ id: index.get(t.id), width: 172, height: 58 })),
  edges: subset.map((e) => ({
    id: 'e' + e.i,
    sources: [index.get(e.from)],
    targets: [index.get(e.to)],
  })),
});
parentPort.postMessage({
  direction,
  focus: all ? null : start,
  width: g.width ?? 180,
  height: g.height ?? 100,
  partial: !all,
  hiddenTables: tables.length - visible.length,
  hiddenEdges: edges.length - subset.length,
  nodes: (g.children ?? []).map((n) => ({
    id: visible[Number(n.id.slice(1))].id,
    x: n.x,
    y: n.y,
    cycle: cyclic.get(visible[Number(n.id.slice(1))].id),
  })),
  routes: (g.edges ?? []).map((e) => ({
    index: Number(e.id.slice(1)),
    sections: (e.sections ?? []).map((s) => [s.startPoint, ...(s.bendPoints ?? []), s.endPoint]),
  })),
});
