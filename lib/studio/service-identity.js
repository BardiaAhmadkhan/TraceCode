import path from 'node:path';

// Docker returns a tar stream for a stopped container's file. Read one bounded regular
// member in memory. The image never gets to create a path or a link on the host.
export function accountFile(archive, name) {
  let result;
  for (let off = 0; off + 512 <= archive.length && archive[off];) {
    const header = archive.subarray(off, off + 512),
      field = (start, end) => header.subarray(start, end).toString().split('\0')[0];
    const sizeText = field(124, 136).trim();
    if (!/^[0-7]{1,12}$/.test(sizeText)) return;
    const size = parseInt(sizeText, 8),
      end = off + 512 + size;
    if (size > 256 * 1024 || end > archive.length) return;
    const type = field(156, 157),
      file = field(0, 100);
    if (type === '0' || type === '') {
      if (result !== undefined || path.posix.basename(file) !== name || file.split('/').includes('..'))
        return;
      result = archive.toString('utf8', off + 512, end);
    } else if (type !== 'x' && type !== 'g') return;
    off += 512 + Math.ceil(size / 512) * 512;
  }
  return result;
}
const uid = (s) => /^\d{1,9}$/.test(s ?? '') && Number(s) > 0;
export function imageIdentity(config, image, passwd = '', groups = '') {
  const declared = String(config.User ?? '').trim();
  const [user, group] = declared.split(':');
  const users = passwd
    .split('\n')
    .map((l) => l.split(':'))
    .filter((fields) => fields.length >= 7 && uid(fields[2]) && uid(fields[3]));
  if (declared && !['root', '0'].includes(user)) {
    const record = users.find((u) => u[0] === user || u[2] === user);
    const gid = group
      ? uid(group)
        ? group
        : groups
            .split('\n')
            .map((l) => l.split(':'))
            .find((g) => g[0] === group && uid(g[2]))?.[2]
      : record?.[3];
    const number = uid(user) ? user : record?.[2];
    return { user: declared, owner: number && gid ? number + ':' + gid : undefined };
  }
  const names = [];
  for (const word of [
    config.Cmd?.[0],
    ...(config.Entrypoint ?? []).slice(0, 1),
    String(image ?? '')
      .split('/')
      .at(-1)
      ?.split(/[:@]/)[0],
  ]) {
    if (typeof word !== 'string') continue;
    const base = path.posix.basename(word).toLowerCase();
    if (
      !['sh', 'bash', 'env', 'entrypoint', 'docker-entrypoint.sh', 'tini', 'dumb-init'].includes(base)
    )
      names.push(base, base.replace(/-server$|d$/, ''));
  }
  for (const name of new Set(names)) {
    const match = users.filter((u) => u[0] === name);
    if (match.length === 1) {
      const owner = match[0][2] + ':' + match[0][3];
      return { user: owner, owner };
    }
  }
  return { user: '1000:1000', owner: '1000:1000' };
}
