import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import policy from '../desktop/posix/host-policy.cjs';
import { targetOptions } from '../desktop/package-posix.mjs';
import { convertPosixMedia } from '../lib/studio/posix-media.js';
import { recoverWorkingTree } from '../lib/coding/versions.js';

test('desktop restore preflight reports unavailable folders before opening project history', async () => {
  const state = await mkdtemp(path.join(os.tmpdir(), 'tracecode-folder-error-'));
  try {
    await assert.rejects(
      recoverWorkingTree(path.join(state, 'removed'), state),
      /selected folder is unavailable/,
    );
    await assert.rejects(
      recoverWorkingTree(fileURLToPath(import.meta.url), state),
      /individual project folder/,
    );
    await assert.rejects(recoverWorkingTree('relative', state), /absolute local project folder/);
  } finally {
    await rm(state, { recursive: true, force: true });
  }
});

test('desktop capability belongs exclusively to the loaded Studio document in its own native window', () => {
  const key = 'a'.repeat(64),
    address = policy.workspaceAddress({ origin: 'http://127.0.0.1:4319', key });
  assert(address);
  assert.equal(policy.workspaceAddress({ key, origin: 'https://example.org' }), null);
  assert.equal(policy.workspaceAddress({ key: 'invalid', origin: address.origin }), null);
  const frame = { url: address.studio };
  const req = {
    frame,
    webContentsId: 7,
    url: address.origin + '/studio-api/review/versions',
    requestHeaders: { 'x-tracecode-desktop': 'untrusted', accept: 'application/json' },
  };
  assert.equal(policy.requestHeaders(req, 7, address, frame)['X-TraceCode-Desktop'], key);
  const first = { ...req, frame: null, url: address.studio, method: 'GET', resourceType: 'mainFrame' };
  assert.equal(policy.requestHeaders(first, 7, address, frame, true)['X-TraceCode-Desktop'], key);
  assert(!policy.requestHeaders(first, 7, address, frame, false)['X-TraceCode-Desktop']);
  assert(
    !policy.requestHeaders({ ...first, resourceType: 'subFrame' }, 7, address, frame, true)[
      'X-TraceCode-Desktop'
    ],
  );
  for (const scoped of [
    { ...req, frame: { url: address.studio } },
    { ...req, frame: null },
    { ...req, webContentsId: 8 },
    { ...req, url: 'http://127.0.0.1:4320/studio-api/review/versions' },
  ])
    assert.deepEqual(policy.requestHeaders(scoped, 7, address, frame), { accept: 'application/json' });
  assert(!policy.trustedDocument(address.studio + '-extra', address));
  assert(policy.validMessage({ id: 1, method: 'select', args: {} }));
  assert(policy.validMessage({ id: 2, method: 'activate', args: {} }));
  for (const m of ['shutdown', 'external', 'folder', 'arbitrary'])
    assert(!policy.validMessage({ id: 1, method: m, args: {} }));
});
test('cross-platform target selection validates OS and architecture before downloads', () => {
  for (const target of ['darwin-arm64', 'darwin-x64', 'linux-arm64', 'linux-x64'])
    assert.equal(targetOptions(['--target=' + target]).target, target);
  for (const arg of ['--target=win32-x86', '--target=../../other', '--other'])
    assert.throws(() => targetOptions([arg]));
});
test(
  'POSIX compatibility previews decode the captured TIFF and AVI and respect cancellation',
  {
    skip:
      process.platform === 'win32' || (process.platform === 'linux' && !existsSync('/usr/bin/ffmpeg')),
  },
  async () => {
    const src = fileURLToPath(new URL('./fixtures/', import.meta.url)),
      scratch = await mkdtemp(path.join(os.tmpdir(), 'tracecode-decoder-test-'));
    try {
      for (const [kind, mime, format, target] of [
        ['image', 'image/tiff', 'selection-image.tiff', 'preview.png'],
        ['video', 'video/x-msvideo', 'selection-motion.avi', 'preview.mp4'],
      ]) {
        const out = path.join(scratch, target);
        await convertPosixMedia(
          { kind, mime },
          path.join(src, format),
          out,
          new AbortController().signal,
          128 * 1024 * 1024,
        );
        const bytes = await readFile(out);
        assert(bytes.length > 32);
        if (kind === 'image') assert.equal(bytes.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
        else assert.equal(bytes.subarray(4, 8).toString(), 'ftyp');
        await assert.rejects(
          convertPosixMedia(
            { kind, mime },
            path.join(src, format),
            out,
            AbortSignal.abort(),
            128 * 1024 * 1024,
          ),
        );
      }
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
  },
);
