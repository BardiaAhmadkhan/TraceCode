import { readText, linesOf } from '../coding/files.js';
import path from 'node:path';
function location(text) {
  let m = /\bFile\s+"([^"\n]+)",\s*line\s+(\d+)/.exec(text);
  if (m) return [m[1], m[2]];
  m = /\bat\s+([\w.$]+)\.([\w$<>]+)\(([^() /\\]+\.java):(\d+)\)/.exec(text);
  if (m) {
    const ns = m[1].split('.').slice(0, -1).join('/');
    return [(ns ? ns + '/' : '') + m[3], m[4]];
  }
  m =
    /\bin\s+(.+?)\s+(?:on\s+line\s+|:line\s+)(\d+)\b/i.exec(text) ||
    /\bin\s+(.+?):line\s+(\d+)/.exec(text);
  if (m) return [m[1], m[2]];
  m =
    /(?:^|[\s("'=])((?:[A-Za-z]:[\\/]|\/|\.\.?[\\/])?[\w.@ +/\\-]+\.[\w+]{1,8})\((\d+)(?:,(\d+))?\)\s*[: ]/.exec(
      text,
    );
  if (m) return [m[1], m[2], m[3]];
  m =
    /(?:^|[\s("'=])((?:\/work\/|[.][/\\])?[\w@./\\+-]+\.[\w+]{1,8}):(\d+)(?::(\d+))?(?=[:)\s,]|$)/.exec(
      text,
    );
  return m && [m[1], m[2], m[3]];
}
export function outputLocations(snapshot, target, output, counts = new Map()) {
  const found = new Map();
  for (const line of String(output || '')
    .split(/\r?\n/)
    .slice(-220)) {
    if (line.length > 3000) continue;
    const match = location(line);
    if (!match) continue;
    let file = match[0].trim().replaceAll('\\', '/'),
      row = Number(match[1]),
      col = Number(match[2]);
    if (!Number.isSafeInteger(row) || row < 1 || row > 5000000) continue;
    // Only resolve paths in the captured checkout. External absolute paths and
    // ambiguous package tails are withheld.
    const absolute = file.startsWith('/work/');
    if (absolute) file = file.slice(6);
    else if (file.startsWith('/') || /^[A-Za-z]:\//.test(file)) continue;
    file = path.posix.normalize(file);
    if (file === '..' || file.startsWith('../')) continue;
    const direct = [
      ...new Set([absolute ? file : path.posix.join(target.dir || '', file), file]),
    ].filter((f) => snapshot.files.has(f));
    let matches = direct;
    if (!matches.length && !absolute && file.includes('/'))
      matches = [...snapshot.files.keys()].filter((f) => f.endsWith('/' + file));
    if (matches.length !== 1) continue;
    file = matches[0];
    const meta = snapshot.files.get(file);
    if (meta.sqlite || meta.size > 2 * 1024 * 1024) continue;
    if (!counts.has(file)) {
      try {
        const data = readText(snapshot.root, file);
        counts.set(file, data.hash === meta.hash ? linesOf(data.text).length : 0);
      } catch {
        counts.set(file, 0);
      }
    }
    if (row > counts.get(file)) continue;
    const key = file + ':' + row;
    if (!found.has(key))
      found.set(key, {
        file,
        line: row,
        ...(Number.isSafeInteger(col) && col > 0 && { column: col }),
        hash: meta.hash,
      });
  }
  return [...found.values()].slice(-12);
}
