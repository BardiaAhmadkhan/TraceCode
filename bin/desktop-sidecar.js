#!/usr/bin/env node
import { recoverWorkingTree } from '../lib/coding/versions.js';
import os from 'node:os';
import { DesktopSetup } from '../lib/installation/setup.js';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createInterface } from 'node:readline';
import { randomBytes } from 'node:crypto';
import { cp, mkdir, mkdtemp, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { startWorkbench } from '../lib/server.js';
import { CodingDesk } from '../lib/coding/controller.js';

const root = fileURLToPath(new URL('../', import.meta.url));
const state =
  process.env.TRACECODE_DESKTOP_STATE ||
  path.join(
    process.platform === 'win32'
      ? (process.env.LOCALAPPDATA ?? os.homedir())
      : process.platform === 'darwin'
        ? path.join(os.homedir(), 'Library', 'Application Support')
        : path.isAbsolute(process.env.XDG_DATA_HOME || '')
          ? process.env.XDG_DATA_HOME
          : path.join(os.homedir(), '.local', 'share'),
    'TraceCode',
  );
const key = randomBytes(32).toString('hex');
const emit = (value) => process.stdout.write(JSON.stringify(value) + '\n');
const installation = new DesktopSetup(state);
let desk;
async function example(name) {
  const folder = path.join(state, 'Examples'),
    dest = path.join(folder, name);
  await mkdir(folder, { recursive: true });
  if ((await stat(dest).catch(() => null))?.isDirectory()) return dest;
  const scratch = await mkdtemp(path.join(folder, '.opening-'));
  try {
    await cp(path.join(root, 'examples/studio', name), scratch, { recursive: true });
    try {
      await rename(scratch, dest);
    } catch (e) {
      if (!(await stat(dest).catch(() => null))?.isDirectory()) throw e;
    }
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
  return dest;
}
const app = await startWorkbench({
  root,
  db: ':memory:',
  port: 0,
  studioHome: true,
  studioHistory: path.join(state, 'archives'),
  desktop: {
    key,
    installation,
    example,
    beforeOpen: (folder) => recoverWorkingTree(folder, state),
    review: (method, args) => desk.call(method, args),
    chatMedia: (p, req, res, id, download) => desk.chat.history.media(p, req, res, id, download),
    versionMedia: (p, req, res, args) => desk.versionStore(p).media(req, res, args),
    storedMedia: (p, args) => desk.versionStore(p).mediaSource(args),
    versionDisplay: (args, res) =>
      desk.versionStore(desk.studio.require(args.project)).display(args, res),
    closing: (p, next) => desk?.disposeProject(p, next),
  },
});
const studio = await app.getStudio();
desk = new CodingDesk(studio, emit, state);
let stopping = false;
async function stop() {
  if (stopping) return;
  stopping = true;
  installation.close();
  try {
    // Close Studio first: this cancels the run and its project-scoped assistant
    // while the archive is still open for the final request checkpoint.
    await app.close();
  } finally {
    try {
      await desk.close();
    } finally {
      process.exit(0);
    }
  }
}
const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
input.on('close', () => void stop());
process.on('SIGTERM', () => void stop());
process.stdout.on('error', (error) => {
  if (error.code === 'EPIPE') void stop();
  else throw error;
});
input.on('line', async (line) => {
  let msg;
  try {
    if (line.length > 19 * 1024 * 1024) throw new Error('Desktop message exceeds its limit.');
    msg = JSON.parse(line);
    if (msg.method === 'shutdown') return void stop();
    if (stopping || !Number.isSafeInteger(msg.id) || msg.id <= 0)
      throw new Error('Invalid desktop request.');
    if (msg.method === 'external') {
      const u = new URL(msg.args.url),
        docs = new Set([
          'https://developers.openai.com/codex/cli/',
          'https://code.claude.com/docs/en/quickstart',
        ]);
      if (
        !docs.has(u.href) &&
        !studio.current?.run?.preview?.pageSession?.allows(u) &&
        !(studio.current && desk.chat.history.permitsUrl(studio.current, u.href)) &&
        !(studio.current && u.origin === studio.current.archive.origin && u.pathname === '/')
      )
        throw new Error('Unknown link.');
      return emit({ event: 'external', url: u.href });
    }
    if (msg.method === 'preference' && msg.args?.callSettings) {
      const args = msg.args.callSettings,
        id = args.provider;
      if (!['codex', 'claude'].includes(id)) throw new Error('Choose an installed assistant.');
      const file = path.join(state, 'call-settings-' + id + '.json');
      if (args.reset === true) {
        await rm(file, { force: true });
        return emit({ id: msg.id, value: {} });
      }
      if (args.settings !== undefined) {
        const { settings } = await desk.options(id, args.settings);
        await mkdir(state, { recursive: true });
        const temp = file + '.' + randomBytes(8).toString('hex');
        try {
          await writeFile(temp, JSON.stringify(settings), { flag: 'wx', mode: 0o600 });
          await rename(temp, file);
        } finally {
          await rm(temp, { force: true });
        }
        return emit({ id: msg.id, value: settings });
      }
      let saved = {};
      try {
        saved = JSON.parse(await readFile(file, 'utf8'));
      } catch {}
      return emit({
        id: msg.id,
        value: saved && typeof saved === 'object' && !Array.isArray(saved) ? saved : {},
      });
    }
    if (msg.method === 'preference') {
      const name = path.join(state, 'preferred-client');
      const provider = msg.args?.provider;
      if (provider !== undefined) {
        if (!['codex', 'claude'].includes(provider)) throw new Error('Unknown assistant.');
        await mkdir(state, { recursive: true });
        const temp = name + '.' + randomBytes(8).toString('hex');
        try {
          await writeFile(temp, provider, { flag: 'wx', mode: 0o600 });
          await rename(temp, name);
        } finally {
          await rm(temp, { force: true });
        }
      }
      return emit({ id: msg.id, value: { provider: await readFile(name, 'utf8').catch(() => null) } });
    }
    const value = await desk.call(msg.method, msg.args);
    emit({ id: msg.id, value });
  } catch (e) {
    emit({ id: msg?.id, error: e.message });
  }
});
emit({ event: 'ready', origin: app.origin, key });
