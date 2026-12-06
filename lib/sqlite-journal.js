// Promoting a rollback journal requires an exclusive lock. SQLite may return
// BUSY immediately on promotion even when a connection has a busy timeout.
const sleeper = new Int32Array(new SharedArrayBuffer(4));
export function enableWal(db, waitMs) {
  const deadline = performance.now() + waitMs;
  let delay = 5;
  for (;;) {
    try {
      if (db.prepare('PRAGMA journal_mode').get().journal_mode !== 'wal')
        db.exec('PRAGMA journal_mode=WAL');
      return;
    } catch (error) {
      const kind = error.errcode & 255;
      const remaining = deadline - performance.now();
      if ((kind !== 5 && kind !== 6) || remaining <= 0) throw error;
      // No statement or transaction remains open on this connection while waiting.
      Atomics.wait(sleeper, 0, 0, Math.min(remaining, delay + Math.random() * delay));
      delay = Math.min(80, delay * 2);
    }
  }
}
