// Collect declarations without running vendor SQL on a different engine.
import { readFile } from 'node:fs/promises';
import path from 'node:path';
export const sqlNames = {
  sqlite: 'SQLite',
  postgres: 'PostgreSQL',
  mysql: 'MySQL',
  duckdb: 'DuckDB',
  mssql: 'SQL Server',
  oracle: 'Oracle',
  bigquery: 'BigQuery',
  snowflake: 'Snowflake',
  clickhouse: 'ClickHouse',
  redshift: 'Redshift',
  mariadb: 'MariaDB',
  mixed: 'Multiple SQL dialects',
};
export const sqlFile = /\.(?:sql|ddl|psql|pgsql|tsql)$/i;
const token =
  /--[^\r\n]*|\/\*[\s\S]*?(?:\*\/|$)|'(?:''|\\[\s\S]|[^'])*(?:'|$)|\$(\w*)\$[\s\S]*?\$\1\$|"(?:[^"]|"")*"|\[(?:[^\]]|\]\])*\]|\x60(?:[^\x60]|\x60\x60)*\x60|[\p{L}_#@$][\p{L}\p{N}_#$@]*|\d+(?:\.\d+)?|\S/gu;
export function sqlTokens(sql) {
  const result = [];
  let line = 1,
    pos = 0;
  for (const m of sql.matchAll(token)) {
    for (let i = pos; i < m.index; i++) if (sql[i] === '\n') line++;
    const raw = m[0],
      at = line;
    for (const c of raw) if (c === '\n') line++;
    pos = m.index + raw.length;
    if (raw.startsWith('--') || raw.startsWith('/*')) continue;
    const quoted = ['[', '"', '\x60'].includes(raw[0]),
      string = raw[0] === "'" || /^\$\w*\$/.test(raw);
    const value = quoted ? raw.slice(1, -1).replace(/""|\]\]|\x60\x60/g, (x) => x[0]) : raw;
    result.push({
      raw,
      value,
      key: !string && !quoted ? raw.toUpperCase() : '',
      ident: !string && (quoted || /^[\p{L}_#@$]/u.test(raw)),
      line: at,
      at: m.index,
      end: pos,
    });
    if (result.length > 350000) throw Error('This SQL file exceeds the declaration reader limit.');
  }
  return result;
}
export function sqlDialect(files, samples) {
  const hints = new Set();
  const markers = {
    mssql: /(?:^|[./_-])(?:mssql|sqlserver|tsql)(?:$|[./_-])/,
    oracle: /(?:^|[./_-])(?:oracle|plsql)(?:$|[./_-])/,
    bigquery: /(?:^|[./_-])bigquery(?:$|[./_-])/,
    snowflake: /(?:^|[./_-])snowflake(?:$|[./_-])/,
    clickhouse: /(?:^|[./_-])clickhouse(?:$|[./_-])/,
    redshift: /(?:^|[./_-])redshift(?:$|[./_-])/,
    mariadb: /(?:^|[./_-])mariadb(?:$|[./_-])/,
    duckdb: /(?:^|[./_-])duckdb(?:$|[./_-])/,
    postgres: /(?:^|[./_-])(?:postgres(?:ql)?|pgsql|psql)(?:$|[./_-])/,
    mysql: /(?:^|[./_-])mysql(?:$|[./_-])/,
    sqlite: /(?:^|[./_-])sqlite3?(?:$|[./_-])/,
  };
  for (const file of files)
    for (const [dialect, match] of Object.entries(markers))
      if (match.test(file.toLowerCase())) hints.add(dialect);
  const declared = new Set();
  const expressions = {
    mssql:
      /\b(?:IDENTITY\s*\(|SET ANSI_NULLS|SET QUOTED_IDENTIFIER|UNIQUEIDENTIFIER|SYSUTCDATETIME\s*\(|CREATE (?:OR ALTER )?PROCEDURE .{0,90} AS BEGIN)/,
    oracle:
      /\b(?:VARCHAR2|NVARCHAR2|NUMBER \(\s*\d+|CREATE (?:OR REPLACE )?PACKAGE BODY|CREATE TABLESPACE)\b/,
    bigquery: /\b(?:INT64|FLOAT64|BIGNUMERIC|OPTIONS \( DESCRIPTION|UNNEST \( GENERATE_ARRAY)\b/,
    snowflake:
      /\b(?:CREATE (?:OR REPLACE )?(?:WAREHOUSE|STAGE)|TIMESTAMP_NTZ|AUTOINCREMENT START|CLUSTER BY LINEAR)\b/,
    clickhouse: /\b(?:MERGETREE|REPLACINGMERGETREE|REPLICATEDMERGETREE|LOWCARDINALITY)\b/,
    redshift: /\b(?:DISTKEY|DISTSTYLE|SORTKEY)\b/,
    duckdb:
      /\b(?:HUGEINT|UHUGEINT|UNION BY NAME|READ_PARQUET|READ_CSV_AUTO|CREATE MACRO|FROM RANGE \()\b/,
    postgres:
      /\b(?:JSONB|BIGSERIAL|SMALLSERIAL|SERIAL|CREATE EXTENSION|SET SEARCH_PATH)\b|: : (?:UUID|TEXT)\b/,
    mysql: /\bAUTO_INCREMENT\b|\bENGINE = (?:INNODB|MYISAM)\b/,
    sqlite: /\b(?:PRAGMA|AUTOINCREMENT|WITHOUT ROWID)\b/,
  };
  for (const sample of samples) {
    const body = sqlTokens(sample)
      .map((t) => t.key || '~')
      .join(' ');
    for (const [dialect, re] of Object.entries(expressions)) if (re.test(body)) declared.add(dialect);
  }
  // A named dialect can intentionally share syntax with another member of its family.
  if (hints.size === 1) return [...hints][0];
  if (hints.size > 1) return 'mixed';
  if (declared.size === 1) return [...declared][0];
  return declared.size ? 'mixed' : 'sqlite';
}
function nameAt(ts, start) {
  if (!ts[start]?.ident) return null;
  let i = start + 1;
  const parts = [ts[start].value];
  while (ts[i]?.key === '.' && ts[i + 1]?.ident) {
    parts.push(ts[i + 1].value);
    i += 2;
  }
  return { parts, i };
}
function group(ts, start) {
  if (ts[start]?.key !== '(') return null;
  const segments = [];
  let depth = 0,
    angles = 0,
    last = start + 1;
  for (let i = start + 1; i < ts.length; i++) {
    const k = ts[i].key;
    if (k === '(') depth++;
    else if (k === '<' && ['ARRAY', 'STRUCT', 'MAP', 'TUPLE'].includes(ts[i - 1]?.key)) angles++;
    else if (k === '>' && angles) angles--;
    else if (k === ')') {
      if (depth) {
        depth--;
        continue;
      }
      segments.push(ts.slice(last, i));
      return { segments, next: i + 1 };
    } else if (k === ',' && !depth && !angles) {
      segments.push(ts.slice(last, i));
      last = i + 1;
    }
  }
  return null;
}
const stops = new Set([
  'NOT',
  'NULL',
  'DEFAULT',
  'PRIMARY',
  'CONSTRAINT',
  'UNIQUE',
  'CHECK',
  'REFERENCES',
  'COLLATE',
  'IDENTITY',
  'GENERATED',
  'AUTO_INCREMENT',
  'COMMENT',
  'ENCODE',
  'MASKING',
  'OPTIONS',
]);
function idOf(parts) {
  return JSON.stringify(parts);
}
export async function declaredSchema(snapshot, target) {
  const tables = new Map(),
    references = [],
    primary = [],
    notes = [];
  let total = 0,
    columns = 0;
  for (const file of target.scripts) {
    const meta = snapshot.files.get(file);
    if (!meta || meta.size > 2 * 1024 * 1024 || (total += meta.size) > 16 * 1024 * 1024)
      throw Error('The SQL definition exceeds the supported source limit.');
    const sql = await readFile(path.join(snapshot.root, file), 'utf8'),
      ts = sqlTokens(sql);
    function constraint(table, seg) {
      const ks = seg.map((t) => t.key),
        at = ks.indexOf('REFERENCES'),
        fk = ks.indexOf('FOREIGN'),
        pk = ks.indexOf('PRIMARY');
      const colNames = (i) =>
        group(seg, i)
          ?.segments.map((a) => a.find((t) => t.ident)?.value)
          .filter(Boolean) ?? [];
      if (pk >= 0)
        primary.push({
          table,
          cols: pk === 0 || ks[0] === 'CONSTRAINT' ? colNames(ks.indexOf('(', pk)) : [seg[0].value],
        });
      if (at >= 0) {
        const to = nameAt(seg, at + 1);
        if (to)
          references.push({
            table,
            to: to.parts,
            from: fk >= 0 ? colNames(ks.indexOf('(', fk)) : [seg[0].value],
            cols: colNames(to.i),
          });
      }
    }
    for (let i = 0; i < ts.length; i++) {
      const k = ts[i].key;
      if (k === 'ALTER' && ts[i + 1]?.key === 'TABLE') {
        const t = nameAt(ts, i + 2);
        if (t) {
          let next = t.i;
          while (next < ts.length && ts[next].key !== ';' && ts[next].key !== 'GO' && next - t.i < 2048)
            next++;
          const seg = ts.slice(t.i, next),
            add = seg.findIndex((s) => s.key === 'ADD');
          if (add >= 0) constraint(idOf(t.parts), seg.slice(add + 1));
        }
        continue;
      }
      if (k !== 'CREATE') continue;
      let j = i + 1;
      if (ts[j]?.key === 'OR' && ts[j + 1]?.key === 'REPLACE') j += 2;
      while (
        [
          'TEMP',
          'TEMPORARY',
          'GLOBAL',
          'LOCAL',
          'EXTERNAL',
          'TRANSIENT',
          'MATERIALIZED',
          'UNLOGGED',
        ].includes(ts[j]?.key)
      )
        j++;
      const kind = ts[j++]?.key;
      if (!['TABLE', 'VIEW'].includes(kind)) continue;
      if (ts[j]?.key === 'IF' && ts[j + 1]?.key === 'NOT' && ts[j + 2]?.key === 'EXISTS') j += 3;
      const n = nameAt(ts, j);
      if (!n) continue;
      const id = idOf(n.parts);
      if (tables.has(id)) {
        notes.push('More than one definition of ' + n.parts.join('.') + ' appears in the scripts.');
        continue;
      }
      const table = {
        id,
        name: n.parts.at(-1),
        namespace: n.parts.slice(0, -1).join('.'),
        kind: kind.toLowerCase(),
        columns: [],
        source: { file, line: ts[i].line, hash: meta.hash },
      };
      tables.set(id, table);
      if (tables.size > 1000) throw Error('Schema exceeds 1,000 relations.');
      const body = group(ts, n.i);
      if (!body) continue;
      for (const col of body.segments) {
        if (!col[0]?.ident) continue;
        constraint(id, col);
        if (
          ['CONSTRAINT', 'PRIMARY', 'FOREIGN', 'CHECK', 'UNIQUE', 'KEY', 'INDEX', 'PERIOD'].includes(
            col[0].key,
          )
        )
          continue;
        let e = 1;
        while (e < col.length && !stops.has(col[e].key)) e++;
        const type = e > 1 ? sql.slice(col[1].at, col[e - 1].end) : '';
        table.columns.push({
          name: col[0].value,
          type: type.slice(0, 140),
          required: col.some((t, i) => t.key === 'NOT' && col[i + 1]?.key === 'NULL'),
          pk: 0,
        });
        if (++columns > 20000) throw Error('Schema exceeds 20,000 columns.');
      }
      i = body.next - 1;
    }
  }
  for (const p of primary) {
    const table = tables.get(p.table);
    p.cols.forEach((n, i) => {
      const matches = table?.columns.filter((c) => c.name.toLowerCase() === n.toLowerCase());
      if (matches?.length === 1) matches[0].pk = i + 1;
    });
  }
  const edges = [];
  for (const r of references) {
    const src = tables.get(r.table);
    if (!src) continue;
    const full =
      r.to.length === 1 && src.namespace ? [...JSON.parse(src.id).slice(0, -1), ...r.to] : r.to;
    let dest = tables.get(idOf(full));
    if (!dest) {
      const matches = [...tables.values()].filter(
        (t) => t.id.toLowerCase() === idOf(full).toLowerCase(),
      );
      if (matches.length === 1) dest = matches[0];
    }
    if (!dest) continue;
    const cols = r.cols.length
      ? r.cols
      : dest.columns
          .filter((c) => c.pk)
          .sort((a, b) => a.pk - b.pk)
          .map((c) => c.name);
    if (r.from.length && r.from.length === cols.length)
      edges.push({ from: src.id, to: dest.id, columns: r.from.map((v, i) => [v, cols[i]]) });
  }
  if (edges.length > 6000) throw Error('Schema exceeds 6,000 relationships.');
  return {
    engine: sqlNames[target.dialect] + ' · source declarations',
    version: '',
    declaredOnly: true,
    tables: [...tables.values()],
    edges,
    notes: [...new Set(notes)].slice(0, 8),
  };
}

export function useSqlEngine(target, dialect) {
  if (!Object.hasOwn(sqlNames, dialect)) throw Error('Unknown SQL dialect.');
  const adapter =
    dialect === 'mysql'
      ? 'mysql'
      : dialect === 'duckdb'
        ? 'duckdb'
        : ['postgres', 'sqlite'].includes(dialect)
          ? 'database'
          : 'sql-source';
  return {
    ...target,
    dialect,
    adapter,
    ...(adapter === 'duckdb' && {
      image: 'python:3.12.12-slim-bookworm',
      wheelRequirements: ['duckdb==1.4.5'],
      probe: ['python', '--version'],
      build: [],
      install: [],
      run: [],
    }),
  };
}
