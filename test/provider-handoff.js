// A loopback-only model fixture verifies the real clients' MCP transport without subscribing or sending a paid turn.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { emitClaude, emitCodex } from './provider-streams.js';
import { gunzipSync, zstdDecompressSync } from 'node:zlib';
import { snapshotProject } from '../lib/studio/snapshot.js';
import { buildSelection } from '../lib/coding/selection.js';
import { findClient, clientArgs, handoff } from '../lib/coding/providers.js';
import { runAnswer, questionText } from '../lib/coding/answers.js';
import { pasteHandoff } from '../lib/coding/packet-mcp.js';
import { turnHookArgs, availableNotifier } from '../lib/coding/turn-hooks.js';

const root = await mkdtemp(
  path.join(process.env.TRACECODE_PROVIDER_WORK ?? os.tmpdir(), 'tracecode-provider-test-'),
);
const project = path.join(root, 'project');
await mkdir(project);
const source = 'export const shippingFee = 7;\n',
  file = 'pricing.ts';
const task = 'Change the selected shipping fee from seven to eight.';
await writeFile(path.join(project, file), source);
const snapshot = await snapshotProject(project),
  p = { id: 'fixture', snapshot };
const packet = buildSelection(p, { kind: 'source', file, line: 1 }, 4096);
const dir = snapshot.parent,
  revision = packet.id;
await writeFile(path.join(dir, revision + '.json'), JSON.stringify({ packet, root: project, task }));
const localEnv = Object.fromEntries(
  Object.entries(process.env).filter(([k]) =>
    /^(PATH|PATHEXT|SystemRoot|WINDIR|COMSPEC|TEMP|TMP|PROGRAMFILES(?:\(X86\))?|PROGRAMDATA|USERPROFILE|APPDATA|LOCALAPPDATA|PROCESSOR_ARCHITECTURE|NUMBER_OF_PROCESSORS|LANG|SHELL|SystemDrive)$/i.test(
      k,
    ),
  ),
);
let id,
  received,
  calls,
  names,
  logs,
  editStep,
  completionSent,
  singlePrompt = false,
  planProbe = false;
const fixtures = [];
const key = 'tracecode-local-fixture';
function collectNames(tools, prefix = '') {
  return (tools ?? []).flatMap((t) => [
    prefix + (t.name ?? t.type),
    ...collectNames(t.tools, prefix + (t.name ?? '') + '::'),
  ]);
}
const claudeStream = (res, tool, params = {}) => emitClaude(res, tool, params, calls);
const codexStream = (res, tool) => emitCodex(res, tool, revision);
const server = createServer(async (req, res) => {
  try {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const bytes = Buffer.concat(chunks),
      encoding = req.headers['content-encoding'];
    const decoded =
      encoding === 'zstd' ? zstdDecompressSync(bytes) : encoding === 'gzip' ? gunzipSync(bytes) : bytes;
    const body = decoded.length ? JSON.parse(decoded) : {};
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname.endsWith('/count_tokens')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end('{"input_tokens":12}');
    }
    if (!url.pathname.endsWith('/messages') && !url.pathname.endsWith('/responses')) {
      logs.push({ unhandled: url.pathname });
      res.writeHead(404);
      return res.end('{}');
    }
    // Only read synthetic inputs from these throwaway clients. Do not log credentials or provider prompt contents.
    calls++;
    const history = JSON.stringify(body.messages ?? body.input ?? []);
    if (history.includes(task) && history.includes('shippingFee = 7')) received = true;
    names = [
      ...collectNames(body.tools),
      ...collectNames(
        (body.input ?? []).filter((v) => v.type === 'tool_search_output').flatMap((v) => v.tools ?? []),
      ),
    ];
    const last = (body.messages ?? body.input)?.at(-1);
    const result = JSON.stringify(last?.content ?? last?.output ?? '');
    logs.push({
      path: url.pathname,
      call: calls,
      model: body.model,
      effort: body.reasoning?.effort ?? body.output_config?.effort ?? null,
      ...(planProbe && {
        nativePlan: (body.input ?? [])
          .filter((m) => m.role === 'developer' || m.role === 'system')
          .some((m) => {
            const text = Array.isArray(m.content)
              ? m.content.map((c) => c.text ?? '').join('\n')
              : String(m.content ?? '');
            return /(?:# Collaboration Mode:\s*Plan\b|# Plan Mode \(Conversational\)|You are (?:now|currently) in Plan mode)/i.test(
              text,
            );
          }),
      }),
      image: history.includes('data:image/') || history.includes('image/png'),
      toolKinds: names.slice(0, 30),
      denied:
        /requested permissions|blocked by policy|requires approval|rejected by user approval settings/i.test(
          result,
        ),
      ...(received && editStep > 0 && { editOutcome: result.slice(0, 480) }),
    });
    const tool = names.find((n) => n.endsWith('get_selection'));
    if (singlePrompt || (planProbe && received)) {
      if (id === 'claude') claudeStream(res, null);
      else codexStream(res, null);
      return;
    }
    if (id === 'claude') {
      if (!received && calls < 4) claudeStream(res, tool, { revision });
      else if (received && editStep++ === 0)
        claudeStream(res, 'Read', { file_path: path.join(project, file) });
      else if (received && editStep === 2)
        claudeStream(res, 'Edit', {
          file_path: path.join(project, file),
          old_string: 'shippingFee = 7',
          new_string: 'shippingFee = 8',
        });
      else if (received && !completionSent) {
        completionSent = true;
        claudeStream(
          res,
          names.find((n) => n.endsWith('finish_request')),
          { revision, summary: 'Review the shipping fee.', checks: ['Inspected the updated file'] },
        );
      } else claudeStream(res, null);
    } else {
      const parts = (tool ?? names.find((n) => n.endsWith('read_mcp_resource')))?.split('::');
      const edit =
        body.tools?.find((t) => t.name === 'apply_patch') ??
        body.tools?.find((t) => t.name === 'exec_command');
      if (received && edit && editStep++ === 0)
        codexStream(res, { name: edit.name, type: edit.type, edit: true });
      else if (received && !completionSent && names.some((n) => n.endsWith('finish_request'))) {
        completionSent = true;
        const parts = names.find((n) => n.endsWith('finish_request')).split('::');
        codexStream(res, {
          name: parts.at(-1),
          namespace: parts.length > 1 ? parts[0] : null,
          params: { revision, summary: 'Review the shipping fee.', checks: [] },
        });
      } else if (received && !completionSent && names.includes('tool_search') && calls < 6)
        codexStream(res, { search: true, params: { query: 'tracecode_selection finish_request' } });
      else
        codexStream(
          res,
          !received && calls < 4 && parts
            ? { name: parts.at(-1), namespace: parts.length > 1 ? parts[0] : null }
            : null,
        );
    }
  } catch (e) {
    logs?.push({ fixtureError: e.name });
    res.writeHead(400);
    res.end('{}');
  }
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const url = 'http://127.0.0.1:' + server.address().port;
async function headless(exe, args, env, input) {
  const child = spawn(exe, args, {
    cwd: project,
    env,
    stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
  let error = '',
    out = '';
  child.stderr.on('data', (c) => (error = (error + c).slice(-2400)));
  child.stdout.on('data', (c) => (out = (out + c).slice(-1700)));
  if (input !== undefined) child.stdin.end(input);
  const timer = setTimeout(() => child.kill(), 75000);
  try {
    const code = await new Promise((resolve, reject) => {
      child.once('exit', resolve);
      child.once('error', reject);
    });
    return { code, out, error };
  } finally {
    clearTimeout(timer);
  }
}
try {
  for (id of process.argv.slice(2).length ? process.argv.slice(2) : ['codex', 'claude']) {
    assert.ok(['claude', 'codex'].includes(id));
    const exe = findClient(id);
    assert.ok(exe, id + ' must be installed');
    const home = path.join(root, id);
    await mkdir(home);
    await writeFile(path.join(project, file), source);
    received = false;
    names = [];
    logs = [];
    calls = 0;
    editStep = 0;
    completionSent = false;
    await rm(path.join(dir, revision + '.done'), { force: true });
    await rm(path.join(dir, revision + '.turn'), { force: true });
    await writeFile(path.join(dir, 'current-request'), revision);
    singlePrompt = false;
    planProbe = false;
    const env = {
      ...localEnv,
      HOME: home,
      CODEX_HOME: home,
      CLAUDE_CONFIG_DIR: home,
      OPENAI_API_KEY: key,
      OPENAI_BASE_URL: url + '/v1',
      ANTHROPIC_API_KEY: key,
      ANTHROPIC_BASE_URL: url,
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
      DISABLE_TELEMETRY: '1',
      DISABLE_AUTOUPDATER: '1',
      ENABLE_TOOL_SEARCH: 'false',
      NO_COLOR: '1',
    };
    const settings = {
      model: id === 'codex' ? 'gpt-5.5' : 'sonnet',
      effort: 'high',
      mode: id === 'codex' ? 'edit' : 'confirm',
    };
    const normal = clientArgs(id, 'task', dir, revision, settings);
    let args;
    if (id === 'codex') {
      const toml = [
        'model="gpt-5.4"',
        'model_provider="tracecode_test"',
        '[model_providers.tracecode_test]',
        'name="TraceCode loopback fixture"',
        'base_url=' + JSON.stringify(url + '/v1'),
        'wire_api="responses"',
        'supports_websockets=false',
        'env_key="OPENAI_API_KEY"',
        '[analytics]',
        'enabled=false',
        '[projects.' + JSON.stringify(project) + ']',
        'trust_level="trusted"',
      ].join('\n');
      await writeFile(path.join(home, 'config.toml'), toml);
      args = ['exec', '--skip-git-repo-check', '--json', ...normal];
    } else
      args = [
        '-p',
        '--strict-mcp-config',
        '--allowedTools',
        'mcp__tracecode_selection__get_selection',
        'mcp__tracecode_selection__finish_request',
        'mcp__tracecode_selection__turn_finished',
        'Read',
        'Edit',
        ...normal,
      ];
    const hooks = await turnHookArgs(id, exe, dir, project, env);
    const { code, out, error } = await headless(exe, [...hooks, ...args], env);
    if (code !== 0 || !received)
      throw new Error(
        id +
          ' did not return selected evidence to the loopback fixture. ' +
          JSON.stringify({
            code,
            calls,
            logs,
            error: error.replaceAll(key, '[fixture]'),
            output: out.replaceAll(key, '[fixture]'),
          }),
      );
    assert.ok(existsSync(path.join(dir, revision + '.read')));
    assert.ok(
      existsSync(path.join(dir, revision + '.done')),
      id +
        ' completion receipt unavailable: ' +
        JSON.stringify({
          completionSent,
          logs,
          hookConfigured: hooks.length > 0,
          turn: existsSync(path.join(dir, revision + '.turn')),
        }),
    );
    for (let i = 0; hooks.length && i < 25 && !existsSync(path.join(dir, revision + '.turn')); i++)
      await new Promise((r) => setTimeout(r, 120));
    if (hooks.length)
      assert.ok(existsSync(path.join(dir, revision + '.turn')), id + ' native turn notification');
    if (id === 'codex') {
      const file = path.join(home, 'config.toml'),
        original = await readFile(file, 'utf8');
      try {
        await writeFile(file, 'notify=["existing-local-notifier"]\n' + original);
        assert.equal(
          await availableNotifier(exe, project, env),
          false,
          'Preserve an existing notifier',
        );
      } finally {
        await writeFile(file, original);
      }
    }
    console.log(
      JSON.stringify({
        provider: id,
        completionReceipt: true,
        clientStopReceipt: existsSync(path.join(dir, revision + '.turn')),
        hookConfigured: hooks.length > 0,
      }),
    );
    assert.ok(
      logs.some((l) => (id === 'codex' ? l.model === settings.model : /sonnet/i.test(l.model))),
      'Requested model reached ' + id + ' endpoint',
    );
    assert.ok(
      logs.some((l) => l.effort === 'high'),
      id + ' did not send selected effort: ' + JSON.stringify(logs.map((l) => [l.model, l.effort])),
    );
    const changed = (await readFile(path.join(project, file), 'utf8')).includes('shippingFee = 8');
    const permissionHeld = logs.some((l) => l.denied);
    assert.ok(
      changed || permissionHeld,
      id + ' did not edit or request permission: ' + JSON.stringify(logs),
    );
    fixtures.push({
      provider: id,
      modelEndpoint: 'loopback',
      receivedSource: true,
      receivedUserTask: true,
      model: logs.find((l) => l.effort === 'high').model,
      reasoningEffort: 'high',
      editedOriginal: changed,
      permissionHeld,
      requests: calls,
    });
    console.log(JSON.stringify(fixtures.at(-1)));
    singlePrompt = true;
    received = false;
    calls = 0;
    logs = [];
    await writeFile(path.join(project, file), source);
    const direct = {
      mode: id === 'codex' ? 'readonly' : 'plan',
      model: id === 'codex' ? 'gpt-6.1-sol' : 'sonnet',
      effort: 'medium',
    };
    const opts = clientArgs(id, 'task', dir, revision, direct, 'manual', 'paste');
    const single = await headless(
      exe,
      [
        ...(id === 'codex'
          ? ['exec', '--skip-git-repo-check', '--json']
          : ['-p', '--strict-mcp-config']),
        ...opts,
      ],
      env,
      pasteHandoff(packet, task).text,
    );
    assert.equal(single.code, 0, single.error);
    assert.equal(calls, 1, 'Single prompt needed one fixture model request.');
    assert.ok(received);
    assert.equal(logs[0].effort, 'medium');
    assert.ok(id === 'codex' ? logs[0].model === direct.model : /sonnet/.test(logs[0].model));
    console.log(
      JSON.stringify({
        provider: id,
        delivery: 'single prompt',
        model: logs[0].model,
        effort: logs[0].effort,
        receivedSource: true,
        requests: calls,
      }),
    );
    received = false;
    calls = 0;
    logs = [];
    singlePrompt = true;
    const reference = (
      await readFile(new URL('../web/studio/orbital-survey.png', import.meta.url))
    ).toString('base64');
    const question = await runAnswer({
      provider: id,
      exe,
      settings: direct,
      prompt: questionText(packet, task),
      image: reference,
      signal: AbortSignal.timeout(75000),
      env,
    });
    assert.match(question.text, /TraceCode local fixture complete/);
    assert.ok(received && logs.some((l) => l.image), 'Actual question and reference reached ' + id);
    assert.ok(
      logs.some((l) => l.effort === 'medium'),
      'Question honored requested effort',
    );
    console.log(
      JSON.stringify({
        provider: id,
        delivery: 'in-app answer',
        receivedImage: true,
        receivedSource: true,
        usage: question.usage,
      }),
    );
    if (id === 'codex' && process.env.TRACECODE_TEST_NATIVE_PLAN === '1') {
      planProbe = true;
      singlePrompt = false;
      received = false;
      calls = 0;
      logs = [];
      const { nativePlanTurn } = await import('./native-plan.js');
      const nativeSettings = { mode: 'plan', model: 'gpt-5.5', effort: 'high' };
      await nativePlanTurn(
        exe,
        clientArgs(id, 'task', dir, revision, nativeSettings),
        project,
        env,
        '/plan ' + handoff(revision),
        () => received,
      );
      assert.ok(
        logs.some((l) => l.nativePlan && l.effort === 'high'),
        'Expected native Plan instructions and high effort in the fixture request',
      );
      console.log(
        JSON.stringify({
          provider: id,
          delivery: 'native /plan in interactive client',
          mode: 'plan',
          receivedSource: received,
          effort: 'high',
        }),
      );
      singlePrompt = true;
      received = false;
      calls = 0;
      logs = [];
      await nativePlanTurn(
        exe,
        clientArgs(id, 'task', dir, revision, nativeSettings, 'manual', 'paste'),
        project,
        env,
        '/plan ' + pasteHandoff(packet, task).text,
        () => received,
      );
      assert.equal(calls, 1);
      assert.ok(logs[0].nativePlan);
      console.log(
        JSON.stringify({
          provider: id,
          delivery: 'single prompt in native Plan mode',
          receivedSource: received,
          effort: logs[0].effort,
          requests: calls,
        }),
      );
    }
  }
} catch (e) {
  console.error(e.message);
  if (planProbe)
    console.error(
      JSON.stringify({
        calls,
        logs: logs.map((l) => ({
          nativePlan: l.nativePlan,
          model: l.model,
          effort: l.effort,
          path: l.path,
        })),
      }),
    );
  throw e;
} finally {
  await new Promise((r) => {
    server.close(r);
    server.closeAllConnections();
  });
  await snapshot.close();
  await rm(root, { recursive: true, force: true, maxRetries: 12, retryDelay: 250 });
}
if (process.env.TRACECODE_TEST_NATIVE_PLAN === '1') process.exit(0);
