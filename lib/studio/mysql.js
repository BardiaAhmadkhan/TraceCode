import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { command } from './process.js';
const quote = (s) => '`' + s.replaceAll('`', '``') + '`';
export class MysqlSession {
  constructor(provider, snapshot, target, session) {
    Object.assign(this, { provider, snapshot, target, session });
    this.name = 'tracecode-db-' + randomBytes(12).toString('hex');
  }
  call(args, opts = {}) {
    return command(this.provider.program, [...this.provider.prefix, ...args], {
      signal: this.session.signal,
      ...opts,
    });
  }
  async sql(query) {
    const out = await this.call(
      [
        'exec',
        '-i',
        this.name,
        'mysql',
        '--binary-mode',
        '--batch',
        '--raw',
        '--skip-column-names',
        '-uroot',
        'tracecode',
      ],
      { input: query, timeout: 45000, maxBytes: 8 * 1024 * 1024 },
    );
    return out.toString().trim().split('\n').filter(Boolean);
  }
  async open() {
    const s = this.session;
    s.phase('provisioning');
    let image;
    try {
      image = (await this.call(['image', 'inspect', '--format', '{{.Id}}', 'mysql:8.4']))
        .toString()
        .trim();
    } catch {
      await this.call(['pull', 'mysql:8.4'], { timeout: 600000, onOutput: s.log });
      image = (await this.call(['image', 'inspect', '--format', '{{.Id}}', 'mysql:8.4']))
        .toString()
        .trim();
    }
    await this.call([
      'run',
      '-d',
      '--name',
      this.name,
      '--label',
      'org.tracecode.sandbox=1',
      '--label',
      'org.tracecode.session=' + this.snapshot.lease.id,
      '--network',
      'none',
      '--read-only',
      '--cap-drop',
      'ALL',
      '--security-opt',
      'no-new-privileges',
      '--pids-limit',
      '256',
      '--memory',
      '1g',
      '--cpus',
      '2',
      '--user',
      '999:999',
      '--tmpfs',
      '/tmp:rw,size=128m,mode=1777',
      '--tmpfs',
      '/var/lib/mysql:rw,size=512m,uid=999,gid=999',
      '--tmpfs',
      '/var/run/mysqld:rw,uid=999,gid=999',
      '-e',
      'MYSQL_ALLOW_EMPTY_PASSWORD=yes',
      '-e',
      'MYSQL_DATABASE=tracecode',
      image,
      '--skip-networking',
      '--local-infile=0',
      '--mysqlx=0',
    ]);
    let version;
    for (let i = 0; i < 125; i++) {
      s.signal.throwIfAborted();
      try {
        [version] = await this.sql('SELECT VERSION();');
        break;
      } catch {
        await delay(400, undefined, { signal: s.signal });
      }
    }
    if (!version)
      throw new Error(
        'MySQL did not finish initialization. ' +
          (await this.call(['logs', '--tail', '6', this.name])).toString(),
      );
    for (const f of this.target.scripts)
      await this.sql(await readFile(path.join(this.snapshot.root, f), 'utf8'));
    const cols = (
      await this.sql(
        "SELECT JSON_ARRAY(TABLE_NAME,COLUMN_NAME,COLUMN_TYPE,IS_NULLABLE,COLUMN_KEY) FROM information_schema.columns WHERE table_schema='tracecode' ORDER BY TABLE_NAME,ORDINAL_POSITION;",
      )
    ).map(JSON.parse);
    const map = new Map();
    for (const [name, col, type, nullable, key] of cols) {
      if (!map.has(name)) map.set(name, { id: name, name, kind: 'table', columns: [] });
      map
        .get(name)
        .columns.push({ name: col, type, required: nullable === 'NO', pk: key === 'PRI' ? 1 : 0 });
    }
    const pks = (
      await this.sql(
        "SELECT JSON_ARRAY(TABLE_NAME,COLUMN_NAME,ORDINAL_POSITION) FROM information_schema.key_column_usage WHERE constraint_schema='tracecode' AND constraint_name='PRIMARY';",
      )
    ).map(JSON.parse);
    for (const [name, col, index] of pks) {
      const c = map.get(name)?.columns.find((c) => c.name === col);
      if (c) c.pk = Number(index);
    }
    const views = await this.sql(
      "SELECT JSON_QUOTE(TABLE_NAME) FROM information_schema.views WHERE table_schema='tracecode';",
    );
    for (const v of views) {
      const t = map.get(JSON.parse(v));
      if (t) t.kind = 'view';
    }
    const keys = (
      await this.sql(
        "SELECT JSON_ARRAY(TABLE_NAME,CONSTRAINT_NAME,COLUMN_NAME,REFERENCED_TABLE_NAME,REFERENCED_COLUMN_NAME) FROM information_schema.key_column_usage WHERE constraint_schema='tracecode' AND referenced_table_name IS NOT NULL ORDER BY TABLE_NAME,CONSTRAINT_NAME,ORDINAL_POSITION;",
      )
    ).map(JSON.parse);
    const groups = new Map();
    for (const [from, k, c, to, tc] of keys) {
      const key = JSON.stringify([from, k]);
      if (!groups.has(key)) groups.set(key, { from, to, columns: [] });
      groups.get(key).columns.push([c, tc]);
    }
    this.schema = { engine: 'MySQL', version, tables: [...map.values()], edges: [...groups.values()] };
    return this.schema;
  }
  async rows({ table, offset = 0 }) {
    const t = this.schema?.tables.find((t) => t.id === table);
    if (!t || !Number.isInteger(offset) || offset < 0 || offset > 1000000)
      throw new Error('Invalid table or page.');
    const cols = t.columns.slice(0, 32),
      pk = t.columns.filter((c) => c.pk).sort((a, b) => a.pk - b.pk);
    const expr = cols.map((c) =>
      /blob|binary|bit\(/i.test(c.type)
        ? 'CONCAT("<",OCTET_LENGTH(' + quote(c.name) + ')," bytes>")'
        : 'LEFT(CAST(' + quote(c.name) + ' AS CHAR),512)',
    );
    const data = (
      await this.sql(
        'SELECT JSON_ARRAY(' +
          expr.join(',') +
          ') FROM ' +
          quote(t.name) +
          (pk.length ? ' ORDER BY ' + pk.map((c) => quote(c.name)).join(',') : '') +
          ' LIMIT 26 OFFSET ' +
          offset +
          ';',
      )
    ).map(JSON.parse);
    return {
      columns: cols.map((c) => c.name),
      rows: data.slice(0, 25),
      more: data.length > 25,
      order: pk.length ? 'primary key' : 'engine order',
      totalColumns: t.columns.length,
    };
  }
  async close() {
    await command(this.provider.program, [...this.provider.prefix, 'rm', '-f', '-v', this.name], {
      timeout: 12000,
    }).catch(() => {});
  }
}
