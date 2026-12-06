// Stored beside the project's original spans. A restored receipt is constructed from
// the trace IDs so late server operations are visible and expired spans are explicit.
export class WorkflowArchive {
  constructor(db) {
    this.db = db;
    db.exec(
      'CREATE TABLE IF NOT EXISTS studio_workflows(id TEXT PRIMARY KEY, stamp INTEGER NOT NULL, receipt TEXT NOT NULL)',
    );
  }
  save(result) {
    const record = {
      id: result.id,
      stamp: Date.now(),
      steps: result.steps.map(({ traceId, start, label }) => ({ traceId, start, label })),
      overflow: !!result.overflow,
      incomplete: !!result.incomplete,
      selection: result.selection,
    };
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db
        .prepare('INSERT OR IGNORE INTO studio_workflows VALUES(?,?,?)')
        .run(record.id, record.stamp, JSON.stringify(record));
      this.db.exec(
        'DELETE FROM studio_workflows WHERE id NOT IN (SELECT id FROM studio_workflows ORDER BY stamp DESC,id DESC LIMIT 32); COMMIT',
      );
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
  }
  get(id) {
    if (typeof id !== 'string' || id.length > 64) return null;
    const row = this.db.prepare('SELECT receipt FROM studio_workflows WHERE id=?').get(id);
    return row ? JSON.parse(row.receipt) : null;
  }
  list() {
    return this.db
      .prepare('SELECT receipt FROM studio_workflows ORDER BY stamp DESC,id DESC LIMIT 32')
      .all()
      .map(({ receipt }) => {
        const r = JSON.parse(receipt);
        return {
          id: r.id,
          stamp: r.stamp,
          count: r.steps.length,
          first: r.steps[0]?.label,
          last: r.steps.at(-1)?.label,
          incomplete: r.incomplete || r.overflow,
        };
      });
  }
  forget(id) {
    this.db.prepare('DELETE FROM studio_workflows WHERE id=?').run(id);
  }
}
