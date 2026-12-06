import path from 'node:path';
import { watch, constants } from 'node:fs';
import { open, lstat, realpath } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { maskedText } from './credentials.js';

const maxIndex = 8 * 1024 * 1024;
const privateName = (file) => {
  const name = file.split('/').at(-1).toLowerCase();
  if (/^\.env(?:\.|$)/.test(name))
    return !/(?:^|\.)(?:example|sample|template|dist|defaults?)(?:\.|$)/.test(name);
  return (
    [
      'credentials.json',
      '.credentials.json',
      'id_rsa',
      'id_ed25519',
      'id_ecdsa',
      '.git-credentials',
      '.netrc',
      '.pypirc',
    ].includes(name) || /\.(?:p12|pfx|keystore)$/.test(name)
  );
};
const stamp = (s) => [s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs, s.nlink].join('/');
function decodeIndex(data, hashBytes) {
  const limit = data.length - hashBytes;
  const fail = () => {
    throw Error('Unsupported Git index metadata.');
  };
  if (limit < 12 || data.toString('ascii', 0, 4) !== 'DIRC') fail();
  const version = data.readUInt32BE(4),
    count = data.readUInt32BE(8);
  if (version < 2 || version > 4 || count > 50000) fail();
  let at = 12,
    previous = Buffer.alloc(0),
    partial = false;
  const names = new Set();
  for (let i = 0; i < count; i++) {
    const start = at;
    at += 40 + hashBytes;
    if (at + 2 > limit) fail();
    const flags = data.readUInt16BE(at);
    at += 2;
    if (flags & 0x4000) {
      if (version === 2) fail();
      at += 2;
    }
    let prefix = 0;
    if (version === 4) {
      if (at >= limit) fail();
      let b = data[at++],
        remove = b & 127;
      while (b & 128) {
        if (at >= limit || remove > previous.length) fail();
        b = data[at++];
        remove = (remove + 1) * 128 + (b & 127);
      }
      if (remove > previous.length) fail();
      prefix = previous.length - remove;
    }
    const nul = data.indexOf(0, at);
    if (nul < at || nul >= limit || prefix + nul - at > 4096) fail();
    const name = prefix
      ? Buffer.concat([previous.subarray(0, prefix), data.subarray(at, nul)])
      : data.subarray(at, nul);
    if ((flags & 0xfff) !== Math.min(4095, name.length)) fail();
    previous = name;
    at = nul + 1;
    if (version < 4) at = start + Math.ceil((at - start) / 8) * 8;
    const file = name.toString('utf8');
    if (!file) {
      partial = true;
      continue;
    }
    if (
      !file.split('/').some((c) => !c || c === '.' || c === '..' || /[\x00-\x1f\\:]/.test(c)) &&
      privateName(file)
    )
      names.add(maskedText(file));
  }
  while (at < limit) {
    if (at + 8 > limit) fail();
    const tag = data.toString('ascii', at, at + 4),
      size = data.readUInt32BE(at + 4);
    at += 8 + size;
    if (!/^[A-Z]/.test(tag)) partial = true;
  }
  if (at !== limit) fail();
  return {
    tracking: partial ? 'partial' : 'checked',
    total: names.size,
    items: [...names]
      .sort()
      .slice(0, 40)
      .map((file) => ({ rule: 'tracked-config', file })),
  };
}
export function trackedConfig(data) {
  for (const [algorithm, n] of [
    ['sha1', 20],
    ['sha256', 32],
  ]) {
    if (data.length < 12 + n) continue;
    const trailer = data.subarray(-n);
    if (
      !trailer.every((b) => b === 0) &&
      !createHash(algorithm).update(data.subarray(0, -n)).digest().equals(trailer)
    )
      continue;
    try {
      return decodeIndex(data, n);
    } catch {
      /* Try the other object format for a zero checksum. */
    }
  }
  return { tracking: 'partial', total: 0, items: [] };
}
async function metadata(file, cap) {
  if (path.relative(file, await realpath(file)) !== '') throw Error('Linked Git metadata.');
  const fd = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const s = await fd.stat({ bigint: true });
    if (!s.isFile() || s.nlink !== 1n || s.size > BigInt(cap))
      throw Error('Git metadata exceeds the local limit.');
    const buffer = Buffer.alloc(Number(s.size));
    let at = 0;
    while (at < buffer.length) {
      const r = await fd.read(buffer, at, buffer.length - at, at);
      if (!r.bytesRead) throw Error('Git metadata changed.');
      at += r.bytesRead;
    }
    if (
      stamp(s) !== stamp(await fd.stat({ bigint: true })) ||
      path.relative(file, await realpath(file)) !== ''
    )
      throw Error('Git metadata changed.');
    return buffer;
  } finally {
    await fd.close();
  }
}
async function gitDirectory(root) {
  const dot = path.join(root, '.git'),
    s = await lstat(dot).catch((e) => {
      if (e.code === 'ENOENT') return null;
      throw e;
    });
  if (!s) return null;
  if (s.isDirectory() && path.relative(dot, await realpath(dot)) === '') return dot;
  const m = (await metadata(dot, 4096))
    .toString()
    .trim()
    .match(/^gitdir: ([^\r\n\0]+)$/);
  if (!m) throw Error('Unsupported Git directory.');
  const dir = path.resolve(root, m[1]),
    parent = path.dirname(dir);
  if (
    path.basename(parent) !== 'worktrees' ||
    !path.basename(path.dirname(parent)).endsWith('.git') ||
    path.relative(dir, await realpath(dir)) !== ''
  )
    throw Error('Unrecognized Git worktree.');
  const back = (await metadata(path.join(dir, 'gitdir'), 4096)).toString().trim();
  if (path.relative(dot, path.resolve(dir, back)) !== '') throw Error('Unverified Git worktree.');
  return dir;
}
export class TrackedConfig {
  constructor(changed) {
    this.changed = changed;
    this.result = { tracking: 'none', total: 0, items: [] };
  }
  async update(root) {
    let dir;
    try {
      dir = await gitDirectory(root);
      if (this.closed) return;
      if (dir !== this.dir) {
        this.watcher?.close();
        this.watcher = null;
        this.dir = dir;
        this.stamp = null;
      }
      if (!dir) {
        this.result = { tracking: 'none', total: 0, items: [] };
        return;
      }
      if (!this.watcher)
        try {
          this.watcher = watch(dir, { persistent: false }, (event, name) => {
            if (!name || name === 'index') this.changed();
          });
          this.watcher.on('error', () => {
            this.watcher?.close();
            this.watcher = null;
          });
        } catch {
          /* Reconciliation checks the index stamp when watching is unavailable. */
        }
      const file = path.join(dir, 'index'),
        s = await lstat(file, { bigint: true }).catch((e) => {
          if (e.code === 'ENOENT') return null;
          throw e;
        });
      const next = s && stamp(s);
      if (this.stamp === next && s) return;
      this.result = s
        ? trackedConfig(await metadata(file, maxIndex))
        : { tracking: 'checked', total: 0, items: [] };
      this.stamp = next;
    } catch {
      if (dir === undefined) {
        this.watcher?.close();
        this.watcher = null;
        this.dir = null;
      }
      this.stamp = null;
      this.result = { tracking: 'partial', total: 0, items: [] };
    }
  }
  close() {
    this.closed = true;
    this.watcher?.close();
  }
}
