import { parentPort, workerData } from 'node:worker_threads';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { createRequire } from 'node:module';
const { root, target } = workerData;
const require = createRequire(import.meta.url),
  quote = (s) => '"' + s.replaceAll('"', '""') + '"';
let db,
  schema,
  pg = false;
function value(v) {
  if (v instanceof Uint8Array) return '<' + v.length + ' bytes>';
  if (v === null) return null;
  if (typeof v === 'bigint') return String(v);
  if (typeof v === 'object') return JSON.stringify(v).slice(0, 512);
  return typeof v === 'string' ? v.slice(0, 512) : v;
}
function sqliteRows(sql, args = []) {
  const st = db.prepare(sql);
  try {
    st.bind(args);
    const rows = [];
    while (st.step()) rows.push(st.getAsObject());
    return rows;
  } finally {
    st.free();
  }
}
async function open() {
  const scripts = await Promise.all(
    (target.scripts ?? []).map(async (file) => ({
      file,
      sql: await readFile(path.join(root, file), 'utf8'),
    })),
  );
  let tables = [],
    edges = [],
    version;
  if (target.dialect === 'postgres') {
    pg = true;
    const { PGlite } = await import('@electric-sql/pglite');
    db = await PGlite.create();
    for (const { file, sql } of scripts) {
      try {
        await db.exec(sql);
      } catch (e) {
        throw new Error(file + ' · ' + e.message);
      }
    }
    const query = async (sql) => (await db.query(sql)).rows;
    version = (await query('SHOW server_version'))[0].server_version;
    const columns =
      await query(`SELECT n.nspname AS ns,c.relname AS name,c.relkind AS kind,a.attname AS col,format_type(a.atttypid,a.atttypmod) AS type,a.attnotnull AS required,
    COALESCE(array_position(k.conkey,a.attnum),0) AS pk
    FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace JOIN pg_attribute a ON a.attrelid=c.oid
    LEFT JOIN pg_constraint k ON k.conrelid=c.oid AND k.contype='p'
    WHERE c.relkind IN ('r','p','v','m') AND n.nspname NOT LIKE 'pg_%' AND n.nspname<>'information_schema' AND a.attnum>0 AND NOT a.attisdropped
    ORDER BY n.nspname,c.relname,a.attnum LIMIT 20001`);
    if (columns.length > 20000) throw new Error('Schema exceeds 20,000 columns.');
    const map = new Map();
    for (const r of columns) {
      const key = JSON.stringify([r.ns, r.name]);
      if (!map.has(key))
        map.set(key, {
          id: key,
          name: r.name,
          namespace: r.ns,
          kind: ['v', 'm'].includes(r.kind) ? 'view' : 'table',
          columns: [],
        });
      map.get(key).columns.push({ name: r.col, type: r.type, required: r.required, pk: Number(r.pk) });
    }
    tables = [...map.values()];
    const keys =
      await query(`SELECT k.oid::text AS ident,sn.nspname AS sns,sc.relname AS src,tn.nspname AS tns,tc.relname AS dst,sa.attname AS sc,ta.attname AS tc FROM pg_constraint k
    JOIN pg_class sc ON sc.oid=k.conrelid JOIN pg_namespace sn ON sn.oid=sc.relnamespace JOIN pg_class tc ON tc.oid=k.confrelid JOIN pg_namespace tn ON tn.oid=tc.relnamespace
    CROSS JOIN LATERAL unnest(k.conkey,k.confkey) WITH ORDINALITY pair(a,b,ord)
    JOIN pg_attribute sa ON sa.attrelid=k.conrelid AND sa.attnum=pair.a JOIN pg_attribute ta ON ta.attrelid=k.confrelid AND ta.attnum=pair.b
    WHERE k.contype='f' ORDER BY k.oid,pair.ord`);
    const grouped = new Map();
    for (const k of keys) {
      if (!grouped.has(k.ident))
        grouped.set(k.ident, {
          from: JSON.stringify([k.sns, k.src]),
          to: JSON.stringify([k.tns, k.dst]),
          columns: [],
        });
      grouped.get(k.ident).columns.push([k.sc, k.tc]);
    }
    edges = [...grouped.values()];
  } else {
    const init = (await import('sql.js')).default,
      SQL = await init({ locateFile: (n) => require.resolve('sql.js/dist/' + n) });
    const bytes = target.database ? await readFile(path.join(root, target.database)) : undefined;
    if (bytes && bytes.subarray(0, 16).toString() !== 'SQLite format 3\0')
      throw new Error('This file does not have a SQLite database header.');
    db = new SQL.Database(bytes);
    db.run(
      'PRAGMA hard_heap_limit=100663296; PRAGMA max_page_count=32768; PRAGMA trusted_schema=OFF; PRAGMA temp_store=MEMORY;',
    );
    for (const { file, sql } of scripts) {
      try {
        db.run(sql);
      } catch (e) {
        throw new Error(file + ' · ' + e.message);
      }
    }
    db.run('PRAGMA query_only=ON; PRAGMA trusted_schema=OFF;');
    version = sqliteRows('SELECT sqlite_version() AS v')[0].v;
    const rows = sqliteRows(
      "SELECT name,type,sql FROM sqlite_schema WHERE type IN ('table','view') AND name NOT GLOB 'sqlite_*' ORDER BY name LIMIT 1001",
    );
    if (rows.length > 1000) throw new Error('Schema exceeds 1,000 relations.');
    for (const r of rows) {
      const cols = sqliteRows(
        'SELECT name,type,"notnull" AS required,pk FROM pragma_table_xinfo(?) WHERE hidden<>1',
        [r.name],
      );
      tables.push({
        id: r.name,
        name: r.name,
        kind: r.type,
        columns: cols.map((c) => ({ ...c, required: !!c.required })),
        definition: r.sql?.slice(0, 10000),
      });
      const constraints = new Map();
      for (const k of sqliteRows('SELECT * FROM pragma_foreign_key_list(?) ORDER BY id,seq', [
        r.name,
      ])) {
        if (!constraints.has(k.id)) constraints.set(k.id, { from: r.name, to: k.table, columns: [] });
        constraints.get(k.id).columns.push([k.from, k.to]);
      }
      edges.push(...constraints.values());
    }
    const canonical = new Map(tables.map((t) => [t.name.toLowerCase(), t]));
    for (const e of edges) {
      const dst = canonical.get(e.to.toLowerCase());
      if (!dst) continue;
      e.to = dst.id;
      const pk = dst.columns.filter((c) => c.pk).sort((a, b) => a.pk - b.pk);
      e.columns.forEach((pair, i) => {
        if (pair[1] == null) pair[1] = pk[i]?.name ?? null;
      });
    }
  }
  if (
    tables.length > 1000 ||
    edges.length > 6000 ||
    tables.reduce((n, t) => n + t.columns.length, 0) > 20000
  )
    throw new Error('Schema exceeds the interactive catalog limit.');
  return (schema = { engine: pg ? 'PostgreSQL (PGlite)' : 'SQLite', version, tables, edges });
}
async function rows({ table, offset = 0 }) {
  const t = schema?.tables.find((t) => t.id === table);
  if (!t || !Number.isInteger(offset) || offset < 0 || offset > 1000000)
    throw new Error('Invalid table or page.');
  const columns = t.columns.slice(0, 32).map((c) => c.name);
  if (!columns.length) return { columns, rows: [], more: false };
  const order = t.columns
    .filter((c) => c.pk)
    .sort((a, b) => a.pk - b.pk)
    .map((c) => quote(c.name))
    .join(',');
  const sql =
    'SELECT ' +
    columns.map(quote).join(',') +
    ' FROM ' +
    (pg ? quote(t.namespace) + '.' : '') +
    quote(t.name) +
    (order ? ' ORDER BY ' + order : '') +
    ' LIMIT 26 OFFSET ' +
    offset;
  const data = pg ? (await db.query(sql)).rows : sqliteRows(sql);
  return {
    columns,
    rows: data.slice(0, 25).map((r) => columns.map((c) => value(r[c]))),
    more: data.length > 25,
    order: order ? 'primary key' : 'engine order',
    totalColumns: t.columns.length,
  };
}
let chain = Promise.resolve();
parentPort.on('message', (m) => {
  chain = chain.then(async () => {
    try {
      const result = m.op === 'open' ? await open() : await rows(m.args);
      parentPort.postMessage({ id: m.id, result });
    } catch (e) {
      parentPort.postMessage({ id: m.id, error: e.message });
    }
  });
});
