import { existsSync } from 'node:fs';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { probe, provision } from './platform.js';

const managed = existsSync(new URL('./installed.json', import.meta.url));
const descriptions = {
  sandbox: 'Runs projects in an isolated local environment.',
  scanner: 'Checks project files before their code runs.',
  media: 'Opens and converts project media on this computer.',
};
const plans = {
  win32: {
    sandbox: 'Prepare the private TraceCode runner using Windows Subsystem for Linux.',
    scanner: 'Check Microsoft Defender and update its protection files.',
    media: 'Enable the Windows media components used for previews.',
  },
  darwin: {
    sandbox: 'Start your local engine, or install Colima and its Docker client.',
    scanner: 'Install ClamAV and download its protection files.',
    media: 'Install FFmpeg for media previews.',
  },
  linux: {
    sandbox: 'Set up a private Podman socket and a compatible client for your account.',
    scanner: 'Install ClamAV and download its protection files.',
    media: 'Install FFmpeg from your distribution.',
  },
};
const names = { sandbox: 'Project sandbox', scanner: 'File protection', media: 'Media tools' };
function readableError(error, fallback) {
  // Native command errors can contain user paths, command lines or long package-manager logs.
  if (error?.code || error?.cmd || error?.killed) return fallback;
  return error instanceof Error && error.message.length <= 220 ? error.message : fallback;
}
export class DesktopSetup {
  constructor(
    state,
    { inspect = probe, install = provision, packaged = managed, platform = process.platform } = {},
  ) {
    this.state = state;
    this.inspect = inspect;
    this.install = install;
    this.packaged = packaged;
    this.platform = platform;
    this.steps = Object.keys(names).map((id) => ({
      id,
      name: names[id],
      detail: descriptions[id],
      status: 'unchecked',
    }));
    this.verified = new Map();
    this.phase = 'idle';
    this.notice = '';
    this.active = null;
    this.abort = new AbortController();
    this.file = path.join(state, 'desktop-setup-v1.json');
    this.receipt = this.load();
  }
  async load() {
    try {
      const result = JSON.parse(await readFile(this.file, 'utf8'));
      return result.schema === 1 && ['ready', 'later'].includes(result.decision)
        ? result.decision
        : null;
    } catch {
      return null;
    }
  }
  async remember(decision) {
    await mkdir(this.state, { recursive: true, mode: 0o700 });
    const temp = this.file + '.' + randomUUID();
    try {
      await writeFile(temp, JSON.stringify({ schema: 1, decision }) + '\n', {
        flag: 'wx',
        mode: 0o600,
      });
      await rename(temp, this.file);
    } finally {
      await rm(temp, { force: true });
    }
    this.receipt = Promise.resolve(decision);
  }
  async view() {
    return {
      platform: this.platform,
      firstRun: this.packaged && !(await this.receipt),
      phase: this.phase,
      notice: this.notice,
      steps: this.steps.map((s) => ({ ...s })),
    };
  }
  async check(reuseHealthy = false) {
    await Promise.all(
      this.steps.map(async (step) => {
        if (
          reuseHealthy &&
          step.status === 'ready' &&
          Date.now() - (this.verified.get(step.id) ?? 0) < 60000
        )
          return;
        step.status = 'checking';
        step.detail = descriptions[step.id];
        try {
          await this.inspect(step.id, this.abort.signal);
          step.status = 'ready';
          this.verified.set(step.id, Date.now());
        } catch {
          this.abort.signal.throwIfAborted();
          step.status = 'needed';
          step.detail = plans[this.platform]?.[step.id] ?? descriptions[step.id];
        }
      }),
    );
  }
  async work(action) {
    this.notice = '';
    this.phase = 'checking';
    await this.check(action === 'install');
    const missing = this.steps.filter((s) => s.status === 'needed').map((s) => s.id);
    if (action === 'install' && missing.length) {
      this.phase = 'installing';
      try {
        await this.install(
          missing,
          (id, detail) => {
            for (const previous of this.steps)
              if (previous.id !== id && previous.status === 'working') {
                previous.status = 'pending';
                previous.detail = 'Waiting for the final check.';
              }
            const row = this.steps.find((s) => s.id === id);
            if (row) {
              row.status = 'working';
              row.detail = detail;
            }
          },
          this.abort.signal,
          this.state,
        );
      } catch (err) {
        this.abort.signal.throwIfAborted();
        this.notice = readableError(
          err,
          'Setup could not finish. Check the system permission prompt and your internet connection, then continue setup.',
        );
      }
      this.phase = 'checking';
      await this.check(true);
    }
    if (this.steps.every((s) => s.status === 'ready')) {
      this.phase = 'ready';
      this.notice = '';
      await this.remember('ready');
    } else {
      this.phase = 'needs-setup';
      if (action === 'install' && !this.notice)
        this.notice =
          this.steps.find((s) => s.id === 'scanner')?.status === 'needed'
            ? 'File protection is still preparing. Check again after the protection files have downloaded.'
            : 'Some tools are still starting. Check again, or continue setup to retry.';
    }
  }
  async act(action) {
    if (!['check', 'install', 'later'].includes(action)) throw Error('Unknown setup action.');
    if (action === 'later') {
      await this.remember('later');
      return this.view();
    }
    if (!this.active) {
      this.active = this.work(action)
        .catch((err) => {
          if (!this.abort.signal.aborted) {
            this.phase = 'needs-setup';
            this.notice = readableError(err, 'Setup was interrupted. Check again to continue.');
          }
        })
        .finally(() => {
          this.active = null;
        });
    }
    return this.view();
  }
  close() {
    this.abort.abort();
  }
}
