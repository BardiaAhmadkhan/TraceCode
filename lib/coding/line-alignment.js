// Compare exact line identities. A stale line is reusable only when every shortest
// insertion/deletion alignment matches it to the same live line.
const maxDistance = 128;
const maxCells = 2_000_000;
const maxLines = 100_000;
const changed = () =>
  Error(
    'The file changed and these lines could not be matched uniquely. Read the current lines and retry.',
  );
const overBudget = () =>
  Error('The file changed beyond the automatic merge limit. Read the current lines and retry.');

function identities(document, pool) {
  const ids = new Uint32Array(document.count);
  for (let i = 0; i < ids.length; i++) {
    const line = document.line(i);
    let id = pool.get(line);
    if (id === undefined) {
      id = pool.size + 1;
      pool.set(line, id);
    }
    ids[i] = id;
  }
  return ids;
}

// Myers' furthest-reaching diagonals find the exact distance before reserving a band.
function distance(a, b) {
  if (Math.abs(a.length - b.length) > maxDistance) throw overBudget();
  let head = 0,
    n = a.length,
    m = b.length;
  while (head < n && head < m && a[head] === b[head]) head++;
  while (n > head && m > head && a[n - 1] === b[m - 1]) {
    n--;
    m--;
  }
  n -= head;
  m -= head;
  if (!n || !m) {
    if (n + m > maxDistance) throw overBudget();
    return n + m;
  }
  const middle = maxDistance + 1,
    far = new Int32Array(2 * maxDistance + 3).fill(-1);
  far[middle + 1] = 0;
  let work = 0;
  for (let d = 0; d <= maxDistance; d++) {
    for (let k = -d; k <= d; k += 2) {
      const i = middle + k;
      let x = k === -d || (k !== d && far[i - 1] < far[i + 1]) ? far[i + 1] : far[i - 1] + 1;
      let y = x - k;
      while (x < n && y < m && a[head + x] === b[head + y]) {
        x++;
        y++;
        if (++work > maxCells) throw overBudget();
      }
      far[i] = x;
      if (x >= n && y >= m) return d;
    }
  }
  throw overBudget();
}

export function alignLines(original, current) {
  const n = original.count,
    m = current.count;
  if (Math.max(n, m) > maxLines) throw overBudget();
  const pool = new Map(),
    a = identities(original, pool),
    b = identities(current, pool);
  const d = distance(a, b),
    removed = (d + n - m) / 2,
    inserted = d - removed,
    width = d + 1;
  if ((n + 1) * width > maxCells) throw overBudget();
  const infinity = d + 1;
  const forward = new Uint8Array((n + 1) * width).fill(infinity);
  const backward = new Uint8Array(forward.length).fill(infinity);
  // Every optimal path contains exactly 'removed' deletions and 'inserted' insertions.
  // No such path can leave -removed <= (j-i) <= inserted.
  for (let i = 0; i <= n; i++) {
    for (let j = Math.max(0, i - removed); j <= Math.min(m, i + inserted); j++) {
      const k = j - i,
        at = i * width + k + removed;
      if (!i && !j) {
        forward[at] = 0;
        continue;
      }
      let best = infinity;
      if (i && k < inserted) best = Math.min(best, forward[at - width + 1] + 1);
      if (j && k > -removed) best = Math.min(best, forward[at - 1] + 1);
      if (i && j && a[i - 1] === b[j - 1]) best = Math.min(best, forward[at - width]);
      forward[at] = best;
    }
  }
  for (let i = n; i >= 0; i--) {
    for (let j = Math.min(m, i + inserted); j >= Math.max(0, i - removed); j--) {
      const k = j - i,
        at = i * width + k + removed;
      if (i === n && j === m) {
        backward[at] = 0;
        continue;
      }
      let best = infinity;
      if (i < n && k > -removed) best = Math.min(best, backward[at + width - 1] + 1);
      if (j < m && k < inserted) best = Math.min(best, backward[at + 1] + 1);
      if (i < n && j < m && a[i] === b[j]) best = Math.min(best, backward[at + width]);
      backward[at] = best;
    }
  }
  return function mapped(i) {
    if (i === -1) return -1;
    if (i === n) return m;
    let result = -1;
    for (let j = Math.max(0, i - removed); j <= Math.min(m, i + inserted); j++) {
      const k = j - i,
        at = i * width + k + removed,
        cost = forward[at];
      if (cost > d) continue;
      if (k > -removed && cost + 1 + backward[at + width - 1] === d) throw changed();
      if (j < m && a[i] === b[j] && cost + backward[at + width] === d) {
        if (result !== -1) throw changed();
        result = j;
      }
    }
    if (result === -1) throw changed();
    return result;
  };
}

export function relocateEdits(edits, map) {
  return edits.map(({ start, end, lines }) => {
    if (start === end) {
      const next = map(start);
      if (map(start - 1) + 1 !== next) throw changed();
      return { start: next, end: next, lines };
    }
    const first = map(start);
    for (let n = start + 1; n < end; n++) if (map(n) !== first + n - start) throw changed();
    return { start: first, end: first + end - start, lines };
  });
}
