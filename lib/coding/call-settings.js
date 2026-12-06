import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { readFile, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
const execute = promisify(execFile);
const levels = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'];
const modelId = /^[a-z0-9][a-z0-9._:/-]{0,119}$/i;
const catalogCache = new Map();
const modes = {
  codex: [
    ['default', 'Client default', 'Use your Codex permissions.'],
    [
      'plan',
      'Plan',
      'TraceCode copies a /plan request for the native Codex prompt. Paste it after sign-in to begin planning.',
    ],
    ['readonly', 'Read only', 'Start Codex with its read-only workspace sandbox.'],
    ['edit', 'Workspace edits', 'Allow work inside this project under Codex approval rules.'],
  ],
  claude: [
    ['default', 'Client default', 'Use your Claude Code permissions.'],
    ['plan', 'Plan', 'Use Claude Code’s native Plan mode.'],
    ['confirm', 'Ask before edits', 'Use the client’s manual permission mode.'],
    ['edit', 'Accept project edits', 'Use the client’s accept-edits permission mode.'],
  ],
};
function catalogModels(raw) {
  const result = [];
  for (const m of raw?.models ?? []) {
    if (
      m.visibility === 'hide' ||
      m.visibility === 'hidden' ||
      !modelId.test(m.slug ?? '') ||
      result.some((r) => r.id === m.slug)
    )
      continue;
    const efforts = (m.supported_reasoning_levels ?? [])
      .map((s) => s.effort)
      .filter((v) => levels.includes(v));
    result.push({ id: m.slug, label: String(m.display_name || m.slug).slice(0, 90), efforts });
    if (result.length >= 100) break;
  }
  return result;
}
async function localCatalog() {
  const file = path.join(
    process.env.CODEX_HOME || path.join(os.homedir(), '.codex'),
    'models_cache.json',
  );
  try {
    const info = await stat(file);
    if (!info.isFile() || info.size > 8 * 1024 * 1024) return [];
    return catalogModels(JSON.parse(await readFile(file, 'utf8')));
  } catch {
    return [];
  }
}
async function probe(id, file) {
  const run = async (args) =>
    (
      await execute(file, args, {
        cwd: os.tmpdir(),
        windowsHide: true,
        timeout: 5000,
        maxBuffer: 8 * 1024 * 1024,
      })
    ).stdout;
  const help = await run(['--help']).catch(() => '');
  let models = [],
    efforts = [],
    choices = modes[id].slice(0, 1);
  if (id === 'codex') {
    const cached = await localCatalog();
    let bundled = [];
    try {
      bundled = catalogModels(JSON.parse(await run(['debug', 'models', '--bundled'])));
    } catch {}
    models = [...new Map([...bundled, ...cached].map((m) => [m.id, m])).values()].slice(0, 100);
    efforts = levels.filter((v) => models.some((m) => m.efforts.includes(v)));
    if (!efforts.length && help.includes('--config')) efforts = ['low', 'medium', 'high'];
    if (help.includes('read-only') && help.includes('workspace-write')) choices = modes.codex;
  } else {
    const permission =
      help.match(/--permission-mode <[^>]+>([\s\S]*?)(?=\r?\n\s{2,}--|\r?\n\s{2,}-[a-z],|$)/)?.[1] ??
      '';
    choices = modes.claude.filter(
      ([key]) =>
        key === 'default' ||
        permission.includes(
          {
            plan: '"plan"',
            confirm: permission.includes('"manual"') ? '"manual"' : '"default"',
            edit: '"acceptEdits"',
          }[key],
        ),
    );
    const effort = help.match(/--effort <[^>]+>([\s\S]*?)(?=\r?\n\s{2,}--|$)/)?.[1] ?? '';
    efforts = levels.filter((v) => new RegExp('\\b' + v + '\\b').test(effort));
    models = help.includes('--model')
      ? ['sonnet', 'opus', 'haiku', ...(help.includes("'fable'") ? ['fable'] : [])].map((v) => ({
          id: v,
          label: v[0].toUpperCase() + v.slice(1),
          efforts: null,
        }))
      : [];
    return {
      modes: choices,
      models,
      efforts,
      customModel: help.includes('--model'),
      manual: permission.includes('"manual"') ? 'manual' : 'default',
    };
  }
  return { modes: choices, models, efforts, customModel: help.includes('--model') };
}
export async function callCapabilities(id, file, refresh = false) {
  const key = id + '\0' + file;
  if (refresh) catalogCache.delete(key);
  if (!catalogCache.has(key)) catalogCache.set(key, probe(id, file));
  return catalogCache.get(key);
}
export function normalizeSettings(value = {}, cap) {
  if (
    !value ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    Object.keys(value).some((k) => !['mode', 'model', 'effort'].includes(k))
  )
    throw new Error('Invalid assistant settings.');
  const mode = value.mode ?? 'default',
    model = value.model ?? '',
    effort = value.effort ?? '';
  if (!cap.modes.some(([id]) => id === mode))
    throw new Error('This client does not support that mode.');
  if (typeof model !== 'string' || (model && (!cap.customModel || !modelId.test(model))))
    throw new Error('Enter a valid model ID for the installed client.');
  const entry = cap.models.find((m) => m.id === model);
  const available = entry?.efforts ?? cap.efforts;
  if (typeof effort !== 'string' || (effort && !available.includes(effort)))
    throw new Error('Choose a reasoning effort supported by this model and client.');
  return { mode, model, effort };
}
export function settingsArgs(id, s, manual = 'manual') {
  const args = [];
  if (s.model) args.push('--model', s.model);
  if (s.effort) {
    if (id === 'codex') {
      args.push('-c', 'model_reasoning_effort=' + JSON.stringify(s.effort));
      if (s.mode === 'plan') args.push('-c', 'plan_mode_reasoning_effort=' + JSON.stringify(s.effort));
    } else args.push('--effort', s.effort);
  }
  if (id === 'codex' && ['readonly', 'edit'].includes(s.mode))
    args.push('--sandbox', s.mode === 'readonly' ? 'read-only' : 'workspace-write');
  if (id === 'claude' && s.mode !== 'default')
    args.push('--permission-mode', { plan: 'plan', confirm: manual, edit: 'acceptEdits' }[s.mode]);
  return args;
}

// The Codex CLI splits -c keys on dots. JSON-quoting a segment creates a different server name.
export function disableOtherServers(servers, keep) {
  if (!Array.isArray(servers)) throw Error('Codex could not verify its configured project tools.');
  return servers
    .filter((s) => s.name !== keep)
    .flatMap((s) => {
      if (typeof s.name !== 'string' || !/^[a-zA-Z0-9_-]+$/.test(s.name))
        throw Error('One configured Codex tool name cannot be isolated for this conversation.');
      return ['-c', 'mcp_servers.' + s.name + '.enabled=false'];
    });
}
