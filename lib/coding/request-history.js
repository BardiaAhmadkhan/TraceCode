import { enableWal } from '../sqlite-journal.js';
import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
export class RequestHistory {
  constructor(dir) {
    this.dir = dir;
  }
  open() {
    if (this.db) return this.db;
    if (this.dir) mkdirSync(this.dir, { recursive: true });
    const db = new DatabaseSync(
      this.dir ? path.join(this.dir, 'assistant-requests.sqlite') : ':memory:',
    );
    try {
      db.exec('PRAGMA busy_timeout=3000');
      if (this.dir) enableWal(db, 3000);
      db.exec(
        'CREATE TABLE IF NOT EXISTS requests(project TEXT NOT NULL,id TEXT NOT NULL,stamp INTEGER NOT NULL,body TEXT NOT NULL,PRIMARY KEY(project,id)); CREATE INDEX IF NOT EXISTS requests_by_time ON requests(project,stamp DESC)',
      );
    } catch (e) {
      db.close();
      throw e;
    }
    this.db = db;
    return db;
  }
  key(project) {
    const p = path.resolve(project.snapshot.origin);
    return createHash('sha256')
      .update(process.platform === 'win32' ? p.toLowerCase() : p)
      .digest('hex');
  }
  add(project, id, packet, task, provider, settings, delivery) {
    const db = this.open(),
      key = this.key(project);
    const body = {
      task,
      provider,
      settings,
      delivery,
      title: packet.title,
      sourceFiles: packet.metrics.files,
      choice: packet.brief?.choice ?? 'auto',
      intent: packet.brief?.intent ?? 'general',
      outcome: packet.brief?.outcome ?? '',
      image: packet.brief?.reference?.name ?? null,
    };
    db.exec('BEGIN IMMEDIATE');
    try {
      db.prepare('INSERT INTO requests VALUES(?,?,?,?)').run(key, id, Date.now(), JSON.stringify(body));
      db.prepare(
        'DELETE FROM requests WHERE project=? AND id NOT IN (SELECT id FROM requests WHERE project=? ORDER BY stamp DESC,rowid DESC LIMIT 20)',
      ).run(key, key);
      db.exec('COMMIT');
    } catch (e) {
      db.exec('ROLLBACK');
      throw e;
    }
  }
  finish(p, id, answer) {
    this.open()
      .prepare(
        "UPDATE requests SET body=json_set(body,'$.answer',?,'$.phase',?,'$.partial',?) WHERE project=? AND id=?",
      )
      .run(answer.text ?? '', answer.phase, answer.partial ? 1 : 0, this.key(p), id);
  }
  list(p) {
    const db = this.open();
    const legacy = db
      .prepare('SELECT id,stamp,body FROM requests WHERE project=? ORDER BY stamp DESC,rowid DESC')
      .all(this.key(p))
      .map(({ id, stamp, body }) => ({ id, stamp, ...JSON.parse(body) }));
    if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE name='chat_turns'").get()) return legacy;
    const chat = db
      .prepare('SELECT body FROM chat_turns WHERE project=? ORDER BY seq DESC LIMIT 20')
      .all(this.key(p))
      .map(({ body }) => {
        const r = JSON.parse(body);
        return {
          id: r.id,
          stamp: r.at,
          task: r.task,
          provider: r.provider,
          title: r.selection || 'Project conversation',
          sourceFiles: r.sourceFiles ?? 0,
          settings: { model: r.model, effort: r.effort },
          delivery: r.readOnly ? 'question' : 'chat',
          chat: true,
          phase: r.phase,
          answer: r.blocks
            .filter((b) => b.kind === 'text')
            .map((b) => b.text)
            .join('\n\n'),
        };
      });
    return [...chat, ...legacy].sort((a, b) => b.stamp - a.stamp).slice(0, 20);
  }
  remove(p, id) {
    const db = this.open(),
      key = this.key(p);
    db.exec('BEGIN IMMEDIATE');
    try {
      db.prepare('DELETE FROM requests WHERE project=? AND id=?').run(key, id);
      if (db.prepare("SELECT 1 FROM sqlite_schema WHERE name='chat_turns'").get()) {
        if (db.prepare('SELECT 1 FROM chat_turns WHERE project=? AND id=? AND active=1').get(key, id))
          throw Error('Finish this reply before removing it.');
        db.prepare('DELETE FROM chat_turns WHERE project=? AND id=?').run(key, id);
        db.exec(
          'DELETE FROM chat_media WHERE NOT EXISTS (SELECT 1 FROM chat_turns t WHERE t.id=chat_media.turn);DELETE FROM chat_blobs WHERE NOT EXISTS (SELECT 1 FROM chat_media m WHERE m.hash=chat_blobs.hash)',
        );
      }
      db.exec('COMMIT');
    } catch (e) {
      db.exec('ROLLBACK');
      throw e;
    }
    return this.list(p);
  }
  close() {
    this.db?.close();
    this.db = null;
  }
}
