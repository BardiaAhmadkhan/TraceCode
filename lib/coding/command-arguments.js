import path from 'node:path';
import { sqlTokens } from '../studio/sql-source.js';

export function projectRelative(cwd, value) {
  if (cwd == null || typeof value !== 'string' || !value || /[\0\\:]/.test(value)) return null;
  const absolute = path.posix.resolve('/work', cwd, value);
  return absolute === '/work' ? '' : absolute.startsWith('/work/') ? absolute.slice(6) : null;
}

export function gitArguments(args) {
  for (let i = 0; i < args.length; i++) {
    const word = args[i];
    if (!word.startsWith('-')) return { verb: word, tail: args.slice(i + 1) };
    if (['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--config-env'].includes(word)) {
      i++;
      continue;
    }
    if (/^(?:--(?:git-dir|work-tree|namespace|config-env)=|-[cC].+)/.test(word)) continue;
    if (
      ![
        '-p',
        '-P',
        '--paginate',
        '--no-pager',
        '--bare',
        '--no-replace-objects',
        '--literal-pathspecs',
        '--no-optional-locks',
      ].includes(word)
    )
      break;
  }
  return { verb: '', tail: [] };
}

export function npmArguments(args, cwd) {
  let scriptRoot = cwd,
    lifecycle = true,
    supported = true;
  const positional = [];
  for (let i = 0; i < args.length; i++) {
    const w = args[i];
    if (w === '--') break;
    if (w === '--prefix' || w.startsWith('--prefix=')) {
      const part = w === '--prefix' ? args[++i] : w.slice(9);
      scriptRoot = projectRelative(cwd, part);
      continue;
    }
    if (w === '--ignore-scripts' || w === '--ignore-scripts=true') {
      lifecycle = false;
      continue;
    }
    if (w === '--ignore-scripts=false') {
      lifecycle = true;
      continue;
    }
    if (['--silent', '-s', '--if-present', '--foreground-scripts'].includes(w)) continue;
    if (w.startsWith('-')) {
      supported = false;
      continue;
    }
    positional.push(w);
  }
  const [verb, name] = positional;
  const script = ['run', 'run-script'].includes(verb)
    ? name
    : ['test', 'start', 'stop', 'restart'].includes(verb)
      ? verb
      : null;
  return { verb, script, scriptRoot, lifecycle, supported };
}

const mutations = new Set(
  'ALTER ATTACH CREATE DELETE DETACH DROP INSERT MERGE REINDEX REPLACE TRUNCATE UPDATE VACUUM UPSERT'.split(
    ' ',
  ),
);
function statementWrites(ts, command) {
  let i = 0;
  if (ts[i]?.key === 'EXPLAIN') {
    if (command !== 'psql') return false;
    i++;
    let executes = false;
    if (ts[i]?.raw === '(') {
      for (i++; i < ts.length && ts[i].raw !== ')'; i++) {
        if (['ANALYZE', 'ANALYSE'].includes(ts[i].key))
          executes = !['FALSE', 'OFF', '0'].includes(ts[i + 1]?.raw.toUpperCase());
      }
      i++;
    } else {
      while (['ANALYZE', 'ANALYSE', 'VERBOSE'].includes(ts[i]?.key)) {
        if (ts[i].key !== 'VERBOSE') executes = true;
        i++;
      }
    }
    if (!executes) return false;
  }
  if (ts[i]?.key !== 'WITH') return mutations.has(ts[i]?.key);
  let depth = 0;
  for (i++; i < ts.length; i++) {
    const t = ts[i];
    if (t.raw === '(') {
      depth++;
      if (depth === 1 && command === 'psql' && mutations.has(ts[i + 1]?.key)) return true;
    } else if (t.raw === ')') depth = Math.max(0, depth - 1);
    else if (!depth) {
      if (mutations.has(t.key)) return true;
      if (['SELECT', 'VALUES', 'TABLE'].includes(t.key)) return false;
    }
  }
  return false;
}
export function sqlMutation(command, args) {
  if (command === 'redis-cli')
    return ['FLUSHDB', 'FLUSHALL', 'DEL', 'UNLINK', 'SET', 'HSET', 'LPUSH', 'SADD'].includes(
      args[0]?.toUpperCase(),
    );
  if (!['sqlite3', 'psql', 'mysql', 'sqlcmd'].includes(command)) return false;
  const queries = [];
  let databaseSeen = false;
  for (let i = 0; i < args.length; i++) {
    const w = args[i];
    if (
      (command === 'sqlite3' && w === '-cmd') ||
      (command === 'psql' && ['-c', '--command'].includes(w)) ||
      (command === 'mysql' && ['-e', '--execute'].includes(w)) ||
      (command === 'sqlcmd' && ['-Q', '-q'].includes(w))
    ) {
      if (args[i + 1]) queries.push(args[++i]);
      continue;
    }
    if (command === 'psql' && w.startsWith('--command=')) queries.push(w.slice(10));
    else if (command === 'mysql' && w.startsWith('--execute=')) queries.push(w.slice(10));
    else if (
      ((command === 'psql' && w.startsWith('-c')) || (command === 'mysql' && w.startsWith('-e'))) &&
      w.length > 2
    )
      queries.push(w.slice(2));
    else if (command === 'sqlite3') {
      if (
        [
          '-init',
          '-separator',
          '-newline',
          '-nullvalue',
          '-vfs',
          '-maxsize',
          '-nonce',
          '-encoding',
        ].includes(w)
      ) {
        i++;
        continue;
      }
      if (w.startsWith('-')) continue;
      if (databaseSeen) queries.push(w);
      else databaseSeen = true;
    }
  }
  for (const sql of queries) {
    let statement = [];
    for (const t of sqlTokens(sql)) {
      if (t.raw === ';') {
        if (statementWrites(statement, command)) return true;
        statement = [];
      } else statement.push(t);
    }
    if (statementWrites(statement, command)) return true;
  }
  return false;
}
