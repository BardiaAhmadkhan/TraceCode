import { enableWal } from './sqlite-journal.js';
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { decodeExport, InputError, traceIdPattern } from './otlp.js';
import { Sources } from './sources.js';

const digestOf = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

// Compare only the fields the previous recorder could retain, including its original link set.
function matchesEarlierCapture(previous, record, base) {
  if (previous.capture === 1) return previous.digest === digestOf(base);
  const { clockId, ...beforeClocks } = record.evidence ?? {};
  const { batchSize, ...beforeBatches } = beforeClocks;
  const older = previous.capture === 2 ? beforeBatches : beforeClocks;
  const matches = (fields) =>
    previous.digest ===
    digestOf({ ...base, evidence: Object.keys(fields).length ? fields : undefined });
  // Capture 3 retained the count in JSON, but its protobuf projection omitted it.
  // Only a previously absent value can be enriched. An existing count must still match exactly.
  return (
    matches(older) || (previous.capture === 3 && batchSize !== undefined && matches(beforeBatches))
  );
}

export class Store {
  constructor({ root, db, maxTraces = 1000, maxSpans = 2048, readOnly = false }) {
    this.sources = new Sources(root);
    for (const n of [maxTraces, maxSpans])
      if (!Number.isSafeInteger(n) || n < 1)
        throw new Error('Retention limits must be positive integers.');
    this.maxTraces = maxTraces;
    this.maxSpans = maxSpans;
    if (readOnly) {
      this.sql = new DatabaseSync(db, { readOnly: true });
      try {
        this.sql.exec('PRAGMA busy_timeout=5000; PRAGMA query_only=ON');
        this.readSnapshot(() => {
          if (
            this.sql.prepare('PRAGMA application_id').get().application_id !== 0x54524345 ||
            this.sql.prepare('PRAGMA user_version').get().user_version !== 2
          )
            throw new Error('Unsupported TraceCode archive.');
          this.verifyRoot();
        });
      } catch (error) {
        this.sql.close();
        throw error;
      }
      this.readOnly = true;
      return;
    }
    if (db !== ':memory:') mkdirSync(path.dirname(path.resolve(db)), { recursive: true });
    this.sql = new DatabaseSync(db);
    try {
      this.sql.exec('PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON; BEGIN IMMEDIATE');
      const marker = this.sql.prepare('PRAGMA application_id').get().application_id;
      const hasTables = this.sql
        .prepare("SELECT 1 FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' LIMIT 1")
        .get();
      const version = this.sql.prepare('PRAGMA user_version').get().user_version;
      if (marker !== 0x54524345 && (marker || version || hasTables))
        throw new Error('Existing database is not a TraceCode archive. Choose a new database path.');
      if (version > 2) throw new Error('This database requires a newer TraceCode.');
      if (!version)
        this.sql.exec(
          [
            'CREATE TABLE metadata(key TEXT PRIMARY KEY, value TEXT NOT NULL)',
            'CREATE TABLE traces(id TEXT PRIMARY KEY, started TEXT NOT NULL, touched INTEGER NOT NULL, count INTEGER NOT NULL DEFAULT 0)',
            'CREATE INDEX traces_started ON traces(started DESC, id)',
            'CREATE INDEX traces_touched ON traces(touched, id)',
            'CREATE TABLE spans(trace TEXT NOT NULL REFERENCES traces(id) ON DELETE CASCADE, id TEXT NOT NULL, parent TEXT, start TEXT NOT NULL, finish TEXT NOT NULL, feature TEXT, file TEXT, symbol TEXT, status TEXT NOT NULL, service TEXT NOT NULL, layer TEXT NOT NULL, digest TEXT NOT NULL, record TEXT NOT NULL, PRIMARY KEY(trace,id))',
            'CREATE INDEX spans_feature ON spans(feature,trace) WHERE feature IS NOT NULL',
            'CREATE INDEX spans_file ON spans(file,symbol,trace) WHERE file IS NOT NULL',
            'PRAGMA application_id=0x54524345',
            'PRAGMA user_version=1',
          ].join(';'),
        );
      if (!version)
        this.sql.prepare("INSERT INTO metadata(key,value) VALUES ('root',?)").run(this.sources.root);
      this.verifyRoot();
      if (version < 2)
        this.sql.exec(
          [
            'ALTER TABLE spans ADD COLUMN capture INTEGER NOT NULL DEFAULT 1',
            'ALTER TABLE spans ADD COLUMN http_status INTEGER',
            'ALTER TABLE spans ADD COLUMN error_type TEXT',
            'CREATE INDEX spans_http ON spans(http_status,start DESC) WHERE http_status IS NOT NULL',
            'CREATE INDEX spans_type ON spans(error_type,start DESC) WHERE error_type IS NOT NULL',
            "CREATE INDEX spans_errors ON spans(start DESC) WHERE status='error'",
            'CREATE INDEX spans_service ON spans(service,start DESC)',
            'CREATE INDEX spans_legacy ON spans(trace,service,status) WHERE capture=1',
            'CREATE TABLE span_links(trace TEXT NOT NULL,span TEXT NOT NULL,ref_trace TEXT NOT NULL,ref_span TEXT NOT NULL,PRIMARY KEY(trace,span,ref_trace,ref_span),FOREIGN KEY(trace,span) REFERENCES spans(trace,id) ON DELETE CASCADE) WITHOUT ROWID',
            'CREATE INDEX links_reverse ON span_links(ref_trace,ref_span,trace,span)',
            'PRAGMA user_version=2',
          ].join(';'),
        );
      this.sql.exec('CREATE INDEX IF NOT EXISTS spans_children ON spans(trace,parent,id)');
      this.sql.exec(
        "CREATE INDEX IF NOT EXISTS spans_consumers ON spans(trace,parent,id) WHERE json_extract(record,'$.kind')=5",
      );
      this.sql.exec(
        "CREATE INDEX IF NOT EXISTS spans_control_history ON spans(file,json_extract(record,'$.controlLabel'),json_extract(record,'$.source.captureHash'),json_extract(record,'$.source.line'),start DESC,trace) WHERE parent IS NULL AND layer='ui' AND file IS NOT NULL",
      );
      this.sql.exec('COMMIT');
      this.sql.exec(
        "CREATE INDEX IF NOT EXISTS spans_revision_line ON spans(file,json_extract(record,'$.source.captureHash'),json_extract(record,'$.source.line'),trace,id) WHERE file IS NOT NULL",
      );
      this.sql.exec(
        "CREATE INDEX IF NOT EXISTS spans_revision_column ON spans(file,json_extract(record,'$.source.captureHash'),json_extract(record,'$.source.line'),json_extract(record,'$.source.column'),trace,id) WHERE file IS NOT NULL AND json_extract(record,'$.source.column') IS NOT NULL",
      );
      if (db !== ':memory:') enableWal(this.sql, 5000);
    } catch (error) {
      this.sql.close();
      throw error;
    }
    this.insertTrace = this.sql.prepare(
      'INSERT OR IGNORE INTO traces(id,started,touched) VALUES(?,?,?)',
    );
    this.updateTrace = this.sql.prepare(
      'UPDATE traces SET started=min(started,?),touched=?,count=? WHERE id=?',
    );
    this.insertSpan = this.sql.prepare(
      'INSERT INTO spans(trace,id,parent,start,finish,feature,file,symbol,status,service,layer,digest,record,capture,http_status,error_type) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,4,?,?)',
    );
    this.lookup = this.sql.prepare('SELECT digest,capture FROM spans WHERE trace=? AND id=?');
    this.upgrade = this.sql.prepare(
      'UPDATE spans SET record=?,digest=?,http_status=?,error_type=?,capture=4 WHERE trace=? AND id=? AND capture<4',
    );
    this.insertLink = this.sql.prepare('INSERT INTO span_links VALUES(?,?,?,?)');
    this.count = this.sql.prepare('SELECT count FROM traces WHERE id=?');
  }
  verifyRoot() {
    if (
      this.sql.prepare("SELECT value FROM metadata WHERE key='root'").get()?.value !== this.sources.root
    )
      throw new Error(
        'Trace database belongs to another source root. Select its original root or a separate database.',
      );
  }
  ingest(payload, { reportUiRoots = false } = {}) {
    if (this.readOnly) throw new Error('The analysis reader is read-only.');
    const rawRoots = reportUiRoots ? new Map() : null;
    const decoded = decodeExport(payload, rawRoots),
      insertedRoots = [];
    const sourceLocations = new Map();
    let retainedRoots;
    let rejected = decoded.rejected;
    this.sql.exec('BEGIN IMMEDIATE');
    try {
      let touched = this.sql.prepare('SELECT COALESCE(max(touched),0) AS tick FROM traces').get().tick;
      const batchTraces = new Map();
      let revisedClock = false;
      for (const record of decoded.records) {
        const { evidence, ...base } = record;
        const { sourceClaim, ...span } = base;
        const { links, ...details } = evidence ?? {};
        const digest = digestOf(record);
        const previous = this.lookup.get(span.traceId, span.spanId);
        if (previous) {
          if (
            previous.capture < 4 &&
            (previous.digest === digest || matchesEarlierCapture(previous, record, base))
          ) {
            // Upgrade a faithful legacy replay without recomputing its source
            // against today's checkout or extending its original retention.
            const old = this.sql
              .prepare('SELECT record FROM spans WHERE trace=? AND id=?')
              .get(span.traceId, span.spanId);
            this.upgrade.run(
              JSON.stringify({ ...JSON.parse(old.record), ...details }),
              digest,
              details.httpStatus ?? null,
              details.errorType ?? null,
              span.traceId,
              span.spanId,
            );
            if (previous.capture === 1) this.saveLinks(span, links);
            if (details.clockId) revisedClock = true;
          } else if (previous.digest !== digest) rejected++;
          continue;
        }
        let state = batchTraces.get(span.traceId);
        if (!state) {
          const existing = this.count.get(span.traceId);
          state = { count: existing?.count ?? 0, started: span.start, touched: 0 };
          batchTraces.set(span.traceId, state);
          if (!existing) this.insertTrace.run(span.traceId, span.start, touched + 1);
        }
        if (state.count >= this.maxSpans) {
          rejected++;
          continue;
        }
        const sourceKey = JSON.stringify(sourceClaim);
        if (!sourceLocations.has(sourceKey))
          sourceLocations.set(sourceKey, this.sources.locate(sourceClaim));
        span.source = sourceLocations.get(sourceKey);
        Object.assign(span, details);
        this.insertSpan.run(
          span.traceId,
          span.spanId,
          span.parentId,
          span.start,
          span.end,
          span.feature ?? null,
          span.source?.file ?? null,
          span.source?.symbol ?? null,
          span.status,
          span.service,
          span.layer,
          digest,
          JSON.stringify(span),
          details.httpStatus ?? null,
          details.errorType ?? null,
        );
        this.saveLinks(span, links);
        if (rawRoots?.has(record)) insertedRoots.push({ id: span.traceId, raw: rawRoots.get(record) });
        state.count++;
        state.touched = ++touched;
        if (span.start < state.started) state.started = span.start;
      }
      if (revisedClock)
        this.sql
          .prepare(
            "INSERT INTO metadata(key,value) VALUES('timing_revision','1') ON CONFLICT(key) DO UPDATE SET value=CAST(value AS INTEGER)+1",
          )
          .run();
      // All writers hold BEGIN IMMEDIATE. Persist each trace's final counter and
      // its last accepted span's ordering token once, before whole-trace eviction.
      for (const [id, state] of batchTraces)
        if (state.touched) this.updateTrace.run(state.started, state.touched, state.count, id);
      this.sql
        .prepare(
          'DELETE FROM traces WHERE id IN (SELECT id FROM traces ORDER BY touched DESC, rowid DESC LIMIT -1 OFFSET ?)',
        )
        .run(this.maxTraces);
      if (reportUiRoots)
        retainedRoots = insertedRoots.filter((row) => this.count.get(row.id)).map((row) => row.raw);
      this.sql.exec('COMMIT');
    } catch (error) {
      this.sql.exec('ROLLBACK');
      throw error;
    }
    const receipt = rejected
      ? {
          partialSuccess: {
            rejectedSpans: String(rejected),
            errorMessage: 'Invalid spans, conflicting identities, or trace capacity exceeded.',
          },
        }
      : {};
    return reportUiRoots ? { receipt, roots: retainedRoots } : receipt;
  }
  saveLinks(span, links) {
    for (const target of links ?? [])
      this.insertLink.run(span.traceId, span.spanId, target.traceId, target.spanId);
  }
  readSnapshot(operation) {
    if (this.sql.isTransaction) return operation();
    this.sql.exec('BEGIN');
    try {
      const result = operation();
      this.sql.exec('COMMIT');
      return result;
    } catch (error) {
      this.sql.exec('ROLLBACK');
      throw error;
    }
  }
  records(traceId) {
    if (!traceIdPattern.test(traceId)) throw new InputError('Expected a lowercase 32-digit trace ID.');
    const rows = this.sql
      .prepare('SELECT record FROM spans WHERE trace=? ORDER BY start,id')
      .all(traceId);
    if (!rows.length) throw new InputError('Trace not found in this archive.', 404);
    return rows.map((row) => JSON.parse(row.record));
  }
  features() {
    return this.sql
      .prepare(
        'SELECT s.feature, count(DISTINCT s.trace) AS traces, max(t.started) AS lastSeen FROM spans s JOIN traces t ON t.id=s.trace WHERE s.feature IS NOT NULL GROUP BY s.feature ORDER BY lastSeen DESC,s.feature',
      )
      .all();
  }
  list({ feature, limit = 40, offset = 0 } = {}) {
    if (!Number.isInteger(limit) || limit < 1 || limit > 100 || !Number.isInteger(offset) || offset < 0)
      throw new InputError('Invalid pagination.');
    const found = this.sql
      .prepare(
        [
          'SELECT t.id AS traceId,t.started,t.count AS spanCount,',
          "(SELECT count(*) FROM spans s WHERE s.trace=t.id AND s.status='error') AS errors,",
          '(SELECT max(finish) FROM spans s WHERE s.trace=t.id) AS ended,',
          '(SELECT json_group_array(feature) FROM (SELECT DISTINCT feature FROM spans s WHERE s.trace=t.id AND feature IS NOT NULL ORDER BY feature)) AS features',
          'FROM traces t WHERE (? IS NULL OR EXISTS (SELECT 1 FROM spans s WHERE s.trace=t.id AND s.feature=?))',
          'ORDER BY t.started DESC,t.id LIMIT ? OFFSET ?',
        ].join(' '),
      )
      .all(feature ?? null, feature ?? null, limit + 1, offset);
    return {
      revision: this.sql
        .prepare("SELECT data_version || ':' || total_changes() AS token FROM pragma_data_version")
        .get().token,
      traces: found.slice(0, limit).map((r) => ({
        ...r,
        features: JSON.parse(r.features),
        durationMs: Number(BigInt(r.ended) - BigInt(r.started)) / 1e6,
      })),
      nextOffset: found.length > limit ? offset + limit : null,
    };
  }
  close() {
    this.sql.close();
  }
}
