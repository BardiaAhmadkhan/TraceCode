const size = (text) => Buffer.byteLength(text, 'utf8');
const arrow = ' → ';
const prefix = '   Observed branch · ';

// A reference expands to exactly the displayed suffix of an observed parent chain.
// Keep substitutions only when the complete serialized brief becomes shorter.
export function workflowSummary(steps) {
  const paths = steps.map((s) => s.path ?? []);
  const detail = steps.map((s, i) =>
    paths[i].length
      ? prefix + paths[i].join(arrow)
      : s.locations?.length
        ? '   Observed locations · ' + s.locations.join(', ')
        : '',
  );
  const suffixes = new Map();
  for (const [i, path] of paths.entries()) {
    for (let at = path.length - 2; at >= 0; at--) {
      const suffix = path.slice(at);
      if (suffix.some((s) => s.startsWith('… '))) break;
      const key = JSON.stringify(suffix);
      if (!suffixes.has(key)) suffixes.set(key, { suffix, uses: [] });
      suffixes.get(key).uses.push({ i, at });
    }
  }
  const occupied = new Set(),
    definitions = [],
    caption = 'Shared execution paths';
  const reserved = new Set();
  for (const path of paths)
    for (const entry of path)
      for (const match of entry.matchAll(/\[Path [1-9]\d*\]/g)) reserved.add(match[0]);
  let nextName = 0;
  for (;;) {
    let name, ref;
    do {
      name = 'Path ' + ++nextName;
      ref = '[' + name + ']';
    } while (reserved.has(ref));

    let best,
      saving = 0;
    for (const { suffix, uses } of suffixes.values()) {
      const free = uses.filter((v) => !occupied.has(v.i));
      if (free.length < 2) continue;
      const line = name + ' · ' + suffix.join(arrow);
      let benefit = -size(line + '\n') - (definitions.length ? 0 : size(caption + '\n'));
      for (const { i, at } of free) {
        const replaced = prefix + [...paths[i].slice(0, at), ref].join(arrow);
        benefit += size(detail[i]) - size(replaced);
      }
      if (benefit > saving) {
        best = { line, free };
        saving = benefit;
      }
    }
    if (!best) break;
    definitions.push(best.line);
    for (const { i, at } of best.free) {
      detail[i] = prefix + [...paths[i].slice(0, at), ref].join(arrow);
      occupied.add(i);
    }
  }
  const lines = ['Workflow steps in recorded order'];
  for (const [i, s] of steps.entries()) {
    lines.push(i + 1 + '. ' + s.label + ' · ' + s.layers.join(', ') + ' · trace ' + s.traceId);
    if (detail[i]) lines.push(detail[i]);
    if (s.also?.length) lines.push('   Also observed · ' + s.also.join(' | '));
  }
  if (definitions.length) lines.push(caption, ...definitions);
  return lines;
}
