import { projectPrivacy } from '../security/private-paths.js';
import { maskedText } from '../security/credentials.js';
import { requestAccess } from './request-language.js';
import { TerminalPrivacy } from '../security/terminal-text.js';
import { randomBytes, createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import { serveMedia, sourceMedia } from '../studio/source-media.js';

function publicReviewRow(row) {
  const privacy = new TerminalPrivacy();
  const blocks = (row.blocks ?? []).map((b) => {
    if (b.kind === 'notice') return { ...b, text: privacy.text(b.text) };
    if (b.kind !== 'permission') return b;
    const { title, effects, scope, explanation, evidence, boundaries } = b;
    const details = Object.fromEntries(
      Object.entries({ title, effects, scope, explanation, evidence, boundaries }).filter(
        ([, value]) => value !== undefined,
      ),
    );
    return { ...b, ...privacy.project(details) };
  });
  return {
    ...row,
    blocks,
    ...(typeof row.notice === 'string' && { notice: privacy.text(row.notice) }),
  };
}
const owner = randomUUID();
const closed = new Set(['complete', 'stopped', 'failed']);
const id = () => randomBytes(12).toString('hex');
const audio = {
  mp3: 'audio/mpeg',
  wav: 'audio/wav',
  m4a: 'audio/mp4',
  oga: 'audio/ogg',
  opus: 'audio/ogg',
  flac: 'audio/flac',
  aac: 'audio/aac',
};
export const mediaLimit = 64 * 1024 * 1024;
export function sharedUrl(value) {
  try {
    const u = new URL(value);
    if (
      u.protocol !== 'https:' ||
      maskedText(u.href) !== u.href ||
      u.username ||
      u.password ||
      u.href.length > 2048 ||
      !u.hostname.includes('.') ||
      /(?:^|\.)(?:localhost|local|internal)$/.test(u.hostname) ||
      /^\d+(?:\.\d+){3}$/.test(u.hostname) ||
      u.hostname.includes(':')
    )
      return null;
    return u.href;
  } catch {
    return null;
  }
}
export function publicMedia(name, bytes) {
  const file =
    path
      .basename(String(name).replaceAll('\\', '/'))
      .replace(/[\x00-\x1f\x7f]/g, ' ')
      .slice(-180) || 'Attachment';
  const ext = path.extname(file).slice(1).toLowerCase();
  let kind = 'file',
    mime = 'application/octet-stream';
  const display = sourceMedia(file, { size: bytes.length, hash: '' });
  if (display) {
    kind = display.kind;
    mime = display.mime;
  }
  if (audio[ext]) {
    kind = 'audio';
    mime = audio[ext];
  }
  return { name: file, kind, mime, bytes: bytes.length };
}
export class ChatHistory {
  constructor(history) {
    this.history = history;
  }
  db() {
    const db = this.history.open();
    if (this.ready === db) return db;
    db.exec(`CREATE TABLE IF NOT EXISTS chat_turns(seq INTEGER PRIMARY KEY,project TEXT NOT NULL,id TEXT UNIQUE NOT NULL,provider TEXT NOT NULL,rev INTEGER NOT NULL,active INTEGER NOT NULL,pid INTEGER NOT NULL,owner TEXT NOT NULL,body TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS chat_recent ON chat_turns(project,provider,seq DESC);
    CREATE UNIQUE INDEX IF NOT EXISTS chat_writer ON chat_turns(project) WHERE active=1;
    CREATE TABLE IF NOT EXISTS chat_media(id TEXT PRIMARY KEY,turn TEXT NOT NULL,hash TEXT NOT NULL,info TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS chat_media_turn ON chat_media(turn);
    CREATE INDEX IF NOT EXISTS chat_media_hash ON chat_media(hash);
    CREATE TABLE IF NOT EXISTS chat_blobs(hash TEXT PRIMARY KEY,bytes BLOB NOT NULL);`);
    this.ready = db;
    return db;
  }
  recover(p) {
    const db = this.db(),
      key = this.history.key(p);
    for (const x of db
      .prepare('SELECT id,pid,owner,body FROM chat_turns WHERE project=? AND active=1')
      .all(key)) {
      if (x.owner === owner) continue;
      try {
        process.kill(x.pid, 0);
        continue;
      } catch (e) {
        if (e.code !== 'ESRCH') continue;
      }
      const row = JSON.parse(x.body);
      row.phase = 'stopped';
      row.notice = 'The app closed before this reply finished.';
      for (const block of row.blocks)
        if (block.kind === 'permission' && block.phase === 'waiting') block.phase = 'cancelled';
      db.prepare(
        'UPDATE chat_turns SET body=?,active=0,rev=rev+1 WHERE id=? AND active=1 AND owner=?',
      ).run(JSON.stringify(publicReviewRow(row)), x.id, x.owner);
    }
  }
  begin(p, row) {
    this.recover(p);
    const db = this.db(),
      key = this.history.key(p);
    db.exec('BEGIN IMMEDIATE');
    try {
      if (db.prepare('SELECT 1 FROM chat_turns WHERE project=? AND active=1').get(key))
        throw Error('A reply is already in progress in this project.');
      db.prepare(
        'INSERT INTO chat_turns(project,id,provider,rev,active,pid,owner,body) VALUES(?,?,?,1,1,?,?,?)',
      ).run(key, row.id, row.provider, process.pid, owner, JSON.stringify(publicReviewRow(row)));
      db.prepare(
        'DELETE FROM chat_turns WHERE project=? AND provider=? AND seq NOT IN (SELECT seq FROM chat_turns WHERE project=? AND provider=? ORDER BY seq DESC LIMIT 80)',
      ).run(key, row.provider, key, row.provider);
      this.sweep(db);
      db.exec('COMMIT');
    } catch (e) {
      db.exec('ROLLBACK');
      throw e;
    }
  }
  sweep(db) {
    db.exec(
      'DELETE FROM chat_media WHERE NOT EXISTS (SELECT 1 FROM chat_turns WHERE chat_turns.id=chat_media.turn);DELETE FROM chat_blobs WHERE NOT EXISTS (SELECT 1 FROM chat_media WHERE chat_media.hash=chat_blobs.hash)',
    );
  }
  save(p, row) {
    const x = this.db()
      .prepare('UPDATE chat_turns SET body=?,rev=rev+1,active=? WHERE id=? AND project=? AND owner=?')
      .run(
        JSON.stringify(publicReviewRow(row)),
        closed.has(row.phase) ? 0 : 1,
        row.id,
        this.history.key(p),
        owner,
      );
    if (!x.changes) throw Error('This conversation is no longer active in this window.');
  }
  list(p, provider, known = {}) {
    this.recover(p);
    const db = this.db(),
      key = this.history.key(p);
    const index = db
      .prepare('SELECT id,rev FROM chat_turns WHERE project=? AND provider=? ORDER BY seq')
      .all(key, provider);
    const get = db.prepare(
      "SELECT json_remove(body,'$.sourceProofs') AS body FROM chat_turns WHERE id=? AND project=?",
    );
    return {
      order: index.map((x) => x.id),
      turns: index
        .filter((x) => known?.[x.id] !== x.rev)
        .map((x) => ({ ...publicReviewRow(JSON.parse(get.get(x.id, key).body)), rev: x.rev })),
    };
  }
  lookup(p, id) {
    const x = this.db()
      .prepare('SELECT body FROM chat_turns WHERE project=? AND id=?')
      .get(this.history.key(p), id);
    return x ? publicReviewRow(JSON.parse(x.body)) : null;
  }
  current(p) {
    const x = this.db()
      .prepare(
        "SELECT id,provider,rev,json_extract(body,'$.phase') AS phase FROM chat_turns WHERE project=? AND active=1",
      )
      .get(this.history.key(p));
    return x ? { ...x, elsewhere: true } : null;
  }
  repeatBasis(p, provider) {
    const revision = projectPrivacy(p.snapshot.origin).revision;
    const rows = this.db()
      .prepare(
        "SELECT id, json_extract(body,'$.task') AS task, json_extract(body,'$.phase') AS phase, " +
          "json_extract(body,'$.privacyRevision') AS privacy, json_extract(body,'$.readOnly') AS readOnly, " +
          "json_extract(body,'$.lockedReadOnly') AS locked, json_extract(body,'$.version.count') AS edits, " +
          "json_extract(body,'$.repeatedTask') AS repeatedTask, json_extract(body,'$.repeatParent') AS repeatParent " +
          'FROM chat_turns WHERE project=? AND provider=? ORDER BY seq DESC LIMIT 8',
      )
      .all(this.history.key(p), provider);
    let latestEdit;
    for (const row of rows) {
      if (row.phase !== 'complete' || (row.privacy ?? 'absent') !== revision) break;
      if (row.locked) return { readOnly: true, task: row.repeatedTask || row.task };
      if (row.edits > 0) latestEdit ??= row.id;
      if (row.repeatedTask)
        return {
          readOnly: !!row.readOnly,
          task: row.repeatedTask,
          parent: row.readOnly ? undefined : (latestEdit ?? row.repeatParent ?? undefined),
        };
      const access = requestAccess(row.task);
      // Older clients filed repeat instructions as questions. Look through
      // those turns for the concrete operation, also when a repeat succeeded.
      if (access.repeat) continue;
      const readOnly = !!row.readOnly || !(row.edits > 0 || access.requestedEdit);
      return { readOnly, task: row.task, parent: readOnly ? undefined : latestEdit };
    }
    return null;
  }
  latestChange(p, provider, { allowInterrupted = false, requireManagedEdit = false } = {}) {
    const row = this.db()
      .prepare(
        "SELECT id,json_extract(body,'$.task') AS task,json_extract(body,'$.phase') AS phase,json_extract(body,'$.privacyRevision') AS privacy,json_extract(body,'$.version.base') AS base,json_extract(body,'$.version.outcome') AS outcome,json_extract(body,'$.managedEditRecorded') AS edited FROM chat_turns WHERE project=? AND provider=? ORDER BY seq DESC LIMIT 1",
      )
      .get(this.history.key(p), provider);
    if (
      !row ||
      (requireManagedEdit && row.edited !== 1) ||
      (row.phase !== 'complete' && !(allowInterrupted && ['failed', 'stopped'].includes(row.phase))) ||
      (row.privacy ?? 'absent') !== projectPrivacy(p.snapshot.origin).revision ||
      !Number.isSafeInteger(row.base) ||
      !Number.isSafeInteger(row.outcome) ||
      row.outcome <= row.base
    )
      return null;
    return {
      id: row.id,
      task: row.task,
      base: row.base,
      outcome: row.outcome,
      ...(row.phase !== 'complete' && { interrupted: true }),
    };
  }
  context(p, provider) {
    const revision = projectPrivacy(p.snapshot.origin).revision;
    const rows = this.db()
      .prepare(
        "SELECT json_remove(body,'$.sourceProofs') AS body FROM chat_turns WHERE project=? AND provider=? AND active=0 ORDER BY seq DESC LIMIT 8",
      )
      .all(this.history.key(p), provider);
    let left = 7200;
    const lines = [];
    for (const x of rows) {
      const r = JSON.parse(x.body);
      if ((r.privacyRevision ?? 'absent') !== revision) continue;
      const words = r.blocks
        .filter((b) => b.kind === 'text' || b.kind === 'media')
        .map((b) => (b.kind === 'text' ? b.text : 'Shared ' + b.name))
        .join('\n');
      const shown = maskedText(r.task + '\n' + words),
        cut = r.task.length + 1;
      const checkpoint =
        ['failed', 'stopped'].includes(r.phase) &&
        Number.isSafeInteger(r.version?.count) &&
        r.version.count > 0
          ? '\nTraceCode recorded ' +
            r.version.count +
            ' changed file(s) between working versions ' +
            r.version.base +
            ' and ' +
            r.version.outcome +
            '. The reply was interrupted. Recheck the working files before continuing.'
          : '';
      const pair =
        'User: ' +
        shown.slice(0, Math.min(850, r.task.length)) +
        '\nAssistant: ' +
        shown.slice(cut, cut + 1600) +
        checkpoint +
        (['failed', 'stopped'].includes(r.phase) && r.observedChecks?.length
          ? '\nEarlier local observations: ' + r.observedChecks.slice(0, 4).join(' ')
          : '');
      if (pair.length > left) break;
      left -= pair.length;
      lines.unshift(pair);
    }
    return lines.join('\n\n');
  }
  attach(p, row, name, bytes, caption = '') {
    if (!Buffer.isBuffer(bytes) || !bytes.length || bytes.length > mediaLimit)
      throw Error('Choose a nonempty attachment up to 64 MiB.');
    const db = this.db(),
      key = this.history.key(p),
      hash = createHash('sha256').update(bytes).digest('hex');
    const info = {
      ...publicMedia(name, bytes),
      caption: String(caption || '').slice(0, 350),
      id: id(),
    };
    db.exec('BEGIN IMMEDIATE');
    try {
      if (
        !db
          .prepare('SELECT 1 FROM chat_turns WHERE project=? AND id=? AND active=1 AND owner=?')
          .get(key, row.id, owner)
      )
        throw Error('This message is closed.');
      const usage = db
        .prepare(
          "SELECT count(*) AS n,coalesce(sum(json_extract(info,'$.bytes')),0) AS total FROM chat_media WHERE turn=?",
        )
        .get(row.id);
      if (usage.n >= 12 || usage.total + bytes.length > 128 * 1024 * 1024)
        throw Error('The attachment limit for this message has been reached.');
      db.prepare('INSERT OR IGNORE INTO chat_blobs VALUES(?,?)').run(hash, bytes);
      db.prepare('INSERT INTO chat_media VALUES(?,?,?,?)').run(
        info.id,
        row.id,
        hash,
        JSON.stringify(info),
      );
      db.exec('COMMIT');
      return info;
    } catch (e) {
      db.exec('ROLLBACK');
      throw e;
    }
  }
  permitsUrl(p, href) {
    if (!sharedUrl(href)) return false;
    return this.db()
      .prepare('SELECT body FROM chat_turns WHERE project=? ORDER BY seq DESC LIMIT 160')
      .all(this.history.key(p))
      .some((x) => JSON.parse(x.body).links?.includes(href));
  }
  async media(p, req, res, asset, download) {
    const db = this.db(),
      r = db
        .prepare(
          'SELECT m.hash,m.info FROM chat_media m JOIN chat_turns t ON t.id=m.turn WHERE m.id=? AND t.project=?',
        )
        .get(asset, this.history.key(p));
    if (!r) return serveMedia(req, res, null);
    const meta = { ...JSON.parse(r.info), hash: r.hash };
    if (download || meta.kind === 'file')
      res.setHeader(
        'content-disposition',
        "attachment; filename*=UTF-8''" + encodeURIComponent(meta.name).replace(/'/g, '%27'),
      );
    const part = db.prepare('SELECT substr(bytes,?,?) AS data FROM chat_blobs WHERE hash=?');
    return serveMedia(
      req,
      res,
      meta,
      function* (first, last) {
        for (let n = first; n <= last; n += 262144) {
          const x = part.get(n + 1, Math.min(262144, last - n + 1), r.hash);
          if (!x) throw Error('Attachment expired.');
          yield Buffer.from(x.data);
        }
      },
      !download && meta.kind !== 'file',
    );
  }
}
