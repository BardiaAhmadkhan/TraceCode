// Each pass takes one witness from each still-active source. This keeps a hot
// line or historical revision from spending the entire inspection budget.
export function* interleave(streams) {
  let active = Array.from(streams, (stream) => stream[Symbol.iterator]());
  while (active.length) {
    const next = [];
    for (const iterator of active) {
      const row = iterator.next();
      if (!row.done) {
        next.push(iterator);
        yield row.value;
      }
    }
    active = next;
  }
}
const line = "json_extract(record,'$.source.line')";
const column = "json_extract(record,'$.source.column')";
const revision = "file=? AND json_extract(record,'$.source.captureHash')=?";
const batch = 16,
  perGroup = 12,
  perSide = 64,
  lineLimit = 8;

export class SourceObservations {
  constructor(sql, limited) {
    this.limited = limited;
    this.pages = 0;
    const indices = new Set(
      sql
        .prepare(
          "SELECT name FROM sqlite_schema WHERE type='index' AND name IN ('spans_revision_line','spans_revision_column')",
        )
        .all()
        .map((row) => row.name),
    );
    this.indexedLines = indices.has('spans_revision_line');
    this.indexedColumns = indices.has('spans_revision_column');
    this.legacyBudget = 4096;
    if (!this.indexedLines || !this.indexedColumns) {
      const select =
        'SELECT record,capture,trace,id,' +
        line +
        ' AS n,' +
        column +
        " AS col,json_extract(record,'$.source.captureHash') AS hash FROM spans WHERE ";
      // Read-only earlier archives cannot install indexes. Stop reading old
      // index entries before filtering or sorting a potentially busy source.
      this.legacy = sql.prepare(
        select +
          (this.indexedLines
            ? revision + ' AND ' + line + ' BETWEEN ? AND ? ORDER BY ' + line + ',trace,id'
            : 'file=?') +
          ' LIMIT ?',
      );
    }
    const seek = (direction) =>
      sql.prepare(
        'SELECT ' +
          line +
          ' AS n FROM spans WHERE ' +
          revision +
          ' AND ' +
          line +
          ' BETWEEN ? AND ? ORDER BY ' +
          line +
          ' ' +
          direction +
          ' LIMIT 1',
      );
    this.first = seek('ASC');
    this.last = seek('DESC');
    const queries = (byColumn) => {
      const coordinate = byColumn ? column : line;
      const base =
        'SELECT record,capture,trace,id,' +
        coordinate +
        ' AS position FROM spans WHERE ' +
        revision +
        ' AND ' +
        line +
        '=?' +
        (byColumn ? ' AND ' + column + ' IS NOT NULL AND ' + column + '>=? AND ' + column + '<?' : '');
      const group = byColumn ? coordinate + ',trace' : 'trace';
      const order = ' ORDER BY ' + group + ',id LIMIT ' + (batch + 1);
      return {
        initial: sql.prepare(base + order),
        afterRow: sql.prepare(
          base + ' AND (' + group + ',id)>(' + (byColumn ? '?,?,?' : '?,?') + ')' + order,
        ),
        afterGroup: sql.prepare(
          base + ' AND ' + (byColumn ? '(' + group + ')>(?,?)' : 'trace>?') + order,
        ),
      };
    };
    this.byLine = queries(false);
    this.byColumn = queries(true);
  }
  locations(file, ref) {
    if (ref.first === ref.last) return [ref.first];
    const low = this.first.get(file, ref.hash, ref.first, ref.last)?.n;
    if (low === undefined) return [];
    const high = this.last.get(file, ref.hash, low, ref.last).n;
    const points = low === high ? [low] : [low, high],
      gaps = [];
    const split = (a, b) => {
      if (a + 1 < b) gaps.push([a + 1, b - 1]);
    };
    split(low, high);
    while (gaps.length) {
      gaps.sort((a, b) => b[1] - b[0] - (a[1] - a[0]) || a[0] - b[0]);
      const [a, b] = gaps.shift(),
        mid = a + Math.floor((b - a) / 2);
      const right = this.first.get(file, ref.hash, mid, b)?.n;
      const left = mid > a && right !== mid ? this.last.get(file, ref.hash, a, mid - 1)?.n : undefined;
      if (right === undefined && left === undefined) continue;
      if (points.length === lineLimit) {
        this.limited.add('sampled source lines');
        break;
      }
      const found =
        right === undefined || (left !== undefined && mid - left <= right - mid) ? left : right;
      points.push(found);
      split(a - 1, found);
      split(found, b + 1);
    }
    return points;
  }
  *rows(file, hash, n, window) {
    const q = window ? this.byColumn : this.byLine;
    const prefix = [file, hash, n, ...(window ?? [])];
    let stmt = q.initial,
      cursor = [],
      lastTrace,
      lastPosition,
      count = 0;
    for (;;) {
      if (this.pages >= 384) {
        this.limited.add('source observation pages');
        return;
      }
      this.pages++;
      const rows = stmt.all(...prefix, ...cursor);
      for (const row of rows.slice(0, batch)) {
        if (lastTrace !== row.trace || lastPosition !== row.position) {
          lastTrace = row.trace;
          lastPosition = row.position;
          count = 0;
        }
        if (++count <= perGroup) yield row;
        else this.limited.add('repeated observations');
      }
      if (rows.length <= batch) return;
      const last = rows[batch - 1],
        following = rows[batch];
      const saturated =
        count >= perGroup && following.trace === last.trace && following.position === last.position;
      cursor = window ? [last.position, last.trace] : [last.trace];
      if (saturated) {
        stmt = q.afterGroup;
        this.limited.add('repeated observations');
      } else {
        stmt = q.afterRow;
        cursor.push(last.id);
      }
    }
  }
  *legacySample(file, ref, windows) {
    const limit = Math.min(1024, this.legacyBudget);
    if (!limit) {
      this.limited.add('legacy observation scan');
      return;
    }
    const args = this.indexedLines ? [file, ref.hash, ref.first, ref.last] : [file];
    const rows = this.legacy.all(...args, limit + 1);
    this.legacyBudget -= Math.min(rows.length, limit);
    if (rows.length > limit) this.limited.add('legacy observation scan');
    let count = 0;
    for (const row of rows.slice(0, limit)) {
      if (
        row.hash !== ref.hash ||
        row.n < ref.first ||
        row.n > ref.last ||
        (windows && !windows.some(([a, b]) => row.col != null && row.col >= a && row.col < b))
      )
        continue;
      if (count++ === perSide) {
        this.limited.add('observations per range');
        return;
      }
      yield row;
    }
  }
  *sample(file, ref) {
    if (ref.columns && !ref.columns.length) return;
    const windows = ref.columns?.slice(0, 96);
    if (ref.columns?.length > 96) this.limited.add('column windows');
    if (!this.indexedLines || (windows && !this.indexedColumns)) {
      yield* this.legacySample(file, ref, windows);
      return;
    }
    const lines = this.locations(file, ref),
      streams = [];
    for (const n of lines) {
      if (windows) for (const window of windows) streams.push(this.rows(file, ref.hash, n, window));
      else streams.push(this.rows(file, ref.hash, n));
    }
    let count = 0;
    for (const row of interleave(streams)) {
      if (count++ === perSide) {
        this.limited.add('observations per range');
        return;
      }
      yield row;
    }
  }
}
