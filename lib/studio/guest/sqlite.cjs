// Only operation names and measured intervals cross the guest boundary.
module.exports = function instrumentSqlite(scope, field, sid, now) {
  let sqlite;
  try {
    sqlite = require('node:sqlite');
  } catch {
    return;
  }
  if (!sqlite.StatementSync || !sqlite.DatabaseSync) return;
  const operations = new WeakMap(),
    prepare = sqlite.DatabaseSync.prototype.prepare;
  sqlite.DatabaseSync.prototype.prepare = function (text, ...args) {
    const result = Reflect.apply(prepare, this, [text, ...args]);
    const verb =
      typeof text === 'string' &&
      /^\s*(SELECT|INSERT|UPDATE|DELETE|REPLACE|CREATE|ALTER|DROP)\b/i.exec(text)?.[1];
    if (verb) operations.set(result, verb.toUpperCase());
    return result;
  };
  for (const method of ['get', 'all', 'run']) {
    const original = sqlite.StatementSync.prototype[method];
    if (!original) continue;
    sqlite.StatementSync.prototype[method] = function (...args) {
      const ctx = scope.getStore(),
        verb = operations.get(this);
      if (!ctx || ctx.closed || !verb || ctx.spans.length >= 128)
        return Reflect.apply(original, this, args);
      const started = now();
      let failed = false;
      try {
        return Reflect.apply(original, this, args);
      } catch (e) {
        failed = true;
        throw e;
      } finally {
        ctx.spans.push({
          traceId: ctx.traceId,
          spanId: sid(),
          parentSpanId: ctx.id,
          name: verb + ' SQLite',
          kind: 3,
          startTimeUnixNano: started,
          endTimeUnixNano: now(),
          status: { code: failed ? 2 : 0 },
          attributes: [
            field('db.system.name', 'sqlite'),
            field('db.operation.name', verb),
            field('tracecode.layer', 'database'),
          ],
        });
      }
    };
  }
};
