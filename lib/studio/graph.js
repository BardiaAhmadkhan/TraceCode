import { dependencyComponents } from '../reasoning/dependency-components.js';
export function layoutSchema(tables, edges) {
  const { parts, rank, out } = dependencyComponents(
    tables.map((t) => t.id),
    edges,
  );
  const bands = new Map(),
    positions = [];
  for (const p of parts
    .map((members, i) => ({ members, rank: rank[i] }))
    .sort((a, b) => a.rank - b.rank || a.members[0].localeCompare(b.members[0]))) {
    for (const id of p.members) {
      const row = bands.get(p.rank) ?? 0;
      positions.push({ id, col: p.rank, row, cycle: p.members.length > 1 || out.get(id).includes(id) });
      bands.set(p.rank, row + 1);
    }
  }
  return positions;
}
