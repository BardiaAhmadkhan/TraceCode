import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

export function childProcess(program, args, options = {}) {
  return spawn(program, args, {
    shell: false,
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'pipe'],
    ...options,
  });
}
export async function command(
  program,
  args,
  {
    input,
    signal,
    timeout = 30000,
    onOutput,
    maxBytes = 1024 * 1024,
    cwd,
    env,
    collectStatus = false,
  } = {},
) {
  signal?.throwIfAborted();
  const bytes = input == null || typeof input === 'string' || ArrayBuffer.isView(input);
  const stream =
    !bytes &&
    (typeof input[Symbol.asyncIterator] === 'function' || typeof input[Symbol.iterator] === 'function');
  if (!bytes && !stream)
    throw new TypeError('Command input must be bytes or an iterable of byte chunks.');
  const child = childProcess(program, args, { cwd, env });
  const stopped = once(child, 'close');
  const errorChunks = [];
  let out = [],
    length = 0,
    err = '',
    reason;
  const stop = () => {
    reason = new Error(signal?.aborted ? 'Launch cancelled.' : 'Command timed out.');
    child.kill();
  };
  const timer = setTimeout(stop, timeout);
  timer.unref();
  signal?.addEventListener('abort', stop, { once: true });
  const withinLimit = (b) => {
    if (reason) return false;
    length += b.length;
    if (length > maxBytes) {
      reason = new Error('Command output exceeded its limit.');
      child.kill();
      return false;
    }
    return true;
  };
  child.stdout.on('data', (b) => {
    if (!withinLimit(b)) return;
    out.push(b);
    onOutput?.(b.toString());
  });
  child.stderr.on('data', (b) => {
    if (collectStatus) {
      if (!withinLimit(b)) return;
      errorChunks.push(b);
    } else err = (err + b.toString()).slice(-6000);
    onOutput?.(b.toString());
  });
  child.stdin.on('error', () => {});
  const sent = stream
    ? pipeline(Readable.from(input, { objectMode: false }), child.stdin).catch((e) => {
        if (!reason) reason = e;
        child.kill();
      })
    : Promise.resolve(child.stdin.end(input));
  try {
    const [code] = await stopped;
    await sent;
    if (reason) throw reason;
    if (collectStatus) {
      if (!Number.isInteger(code)) throw Error('The command stopped without an exit code.');
      return { exitCode: code, stdout: Buffer.concat(out), stderr: Buffer.concat(errorChunks) };
    }
    if (code !== 0)
      throw new Error(
        (
          err.trim() ||
          Buffer.concat(out).toString().slice(-3000) ||
          program + ' exited with ' + code
        ).replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, ''),
      );
    return Buffer.concat(out);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', stop);
  }
}
