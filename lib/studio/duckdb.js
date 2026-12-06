const quote = (s) => '"' + s.replaceAll('"', '""') + '"';
const identity = (schema, name) => JSON.stringify([schema, name]);
export class DuckDbSession {
  constructor(runner, target) {
    this.runner = runner;
    this.target = target;
  }
  async command(args) {
    const bytes = await this.runner.execute(['python', '-I', '/work/.tracecode/duckdb-service.py'], {
      input: JSON.stringify(args),
      timeout: 60000,
      maxBytes: 12 * 1024 * 1024,
    });
    const value = JSON.parse(bytes.toString());
    if (value.error) throw Error(value.error);
    return value;
  }
  async open() {
    const data = await this.command({
      init: true,
      scripts: this.target.scripts ?? [],
      database: this.target.database,
    });
    const tables = new Map();
    for (const [ns, name, kind, col, type, required] of data.columns) {
      const id = identity(ns, name);
      if (!tables.has(id))
        tables.set(id, {
          id,
          namespace: ns,
          name,
          kind: kind === 'VIEW' ? 'view' : 'table',
          columns: [],
        });
      tables.get(id).columns.push({ name: col, type, required, pk: 0 });
    }
    const edges = [];
    for (const [ns, name, kind, cols, ref, targets] of data.constraints) {
      const from = identity(ns, name);
      if (kind === 'PRIMARY KEY')
        for (const [i, n] of cols.entries()) {
          const c = tables.get(from)?.columns.find((c) => c.name === n);
          if (c) c.pk = i + 1;
        }
      if (kind === 'FOREIGN KEY' && tables.has(identity(ns, ref)))
        edges.push({ from, to: identity(ns, ref), columns: cols.map((n, i) => [n, targets[i]]) });
    }
    if (tables.size > 1000 || edges.length > 6000)
      throw Error('Schema exceeds the interactive catalog limit.');
    return (this.schema = {
      engine: 'DuckDB',
      version: data.version,
      tables: [...tables.values()],
      edges,
    });
  }
  async rows({ table, offset = 0 }) {
    const t = this.schema?.tables.find((t) => t.id === table);
    if (!t || !Number.isSafeInteger(offset) || offset < 0 || offset > 1000000)
      throw Error('Invalid table or page.');
    const columns = t.columns.slice(0, 32).map((c) => c.name),
      pk = t.columns
        .filter((c) => c.pk)
        .sort((a, b) => a.pk - b.pk)
        .map((c) => quote(c.name));
    const sql =
      'SELECT ' +
      columns.map(quote).join(',') +
      ' FROM ' +
      quote(t.namespace) +
      '.' +
      quote(t.name) +
      (pk.length ? ' ORDER BY ' + pk.join(',') : '') +
      ' LIMIT 26 OFFSET ' +
      offset;
    const { rows } = await this.command({ sql });
    return {
      columns,
      rows: rows.slice(0, 25),
      more: rows.length > 25,
      totalColumns: t.columns.length,
      order: pk.length ? 'primary key' : 'engine order',
    };
  }
  async close() {}
}
