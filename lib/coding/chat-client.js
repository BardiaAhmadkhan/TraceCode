import { visualInputs, visualBlocks, localVisuals } from './selected-visuals.js';
import { lstatSync, realpathSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { channel } from 'node:diagnostics_channel';
import { createInterface } from 'node:readline';
import { mkdir, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { command } from '../studio/process.js';
import { settingsArgs, disableOtherServers } from './call-settings.js';

const toolServer = fileURLToPath(new URL('../../bin/chat-mcp.js', import.meta.url));
const disabled = [
  'shell_tool',
  'unified_exec',
  'apps',
  'plugins',
  'hooks',
  'computer_use',
  'multi_agent',
  'multi_agent_v2',
  'code_mode',
  'js_repl',
  'in_app_browser',
];
const transport = channel('tracecode.chat.transport');
const errorKinds = new Map([
  ['contextWindowExceeded', 'context'],
  ['sessionBudgetExceeded', 'budget'],
  ['usageLimitExceeded', 'quota'],
  ['rateLimitExceeded', 'quota'],
  ['serverOverloaded', 'capacity'],
  ['flexUnavailable', 'capacity'],
  ['policyCapacityUnavailable', 'capacity'],
  ['modelNotFound', 'model'],
  ['unauthorized', 'auth'],
  ['httpConnectionFailed', 'connection'],
  ['responseStreamConnectionFailed', 'connection'],
  ['responseStreamDisconnected', 'connection'],
  ['responseTooManyFailedAttempts', 'connection'],
  ['sandboxError', 'sandbox'],
  ['internalServerError', 'provider'],
]);
export function clientErrorKind(info) {
  const name =
    typeof info === 'string' ? info : info && typeof info === 'object' ? Object.keys(info)[0] : null;
  return errorKinds.get(name) ?? 'unspecified';
}
const publicAgentItem = (item) =>
  item?.type === 'agentMessage' &&
  typeof item.id === 'string' &&
  item.id.length > 0 &&
  !item.moderation?.moderated &&
  !item.moderation?.display &&
  (!item.delivery || item.delivery === 'async') &&
  (item.phase == null || item.phase === 'partial_answer' || item.phase === 'final_answer');
export function completedAnswer(turn) {
  if (turn?.status !== 'completed' || !Array.isArray(turn.items)) return null;
  const item = turn.items.findLast(
    (x) => x?.type === 'agentMessage' && (x.phase == null || x.phase === 'final_answer'),
  );
  return publicAgentItem(item) && typeof item.text === 'string' && item.text.trim() ? item : null;
}
const failMessage = (message, kind) => {
  if (kind === 'context')
    return 'The assistant reached its context limit before finishing this reply. Your conversation is saved.';
  if (kind === 'capacity') return 'The assistant service is busy. Your conversation is saved.';
  if (kind === 'budget' || kind === 'quota' || kind === 'model')
    return 'The assistant reached an account limit or could not use this model. Check Assistant settings.';
  if (kind === 'auth') return 'Open Assistant settings and sign in, then send your message again.';
  if (/auth|sign.?in|log.?in|401|api.?key/i.test(message))
    return 'Open Assistant settings and sign in, then send your message again.';
  if (/quota|rate.limit|credits|model.*(?:not found|unavailable)/i.test(message))
    return 'Your assistant could not use the selected model or account. Check Assistant settings or try again.';
  return 'The assistant connection ended before the reply was complete. Your message is saved.';
};
const safeMessage = (s) =>
  String(s ?? '')
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '')
    .slice(0, 64000);
// Direct provider file permissions apply only to the client's private scratch tree.
// Durable project edits use the project broker and its revision checks.
export function clientFileTargets(root, names) {
  if (!Array.isArray(names) || !names.length || names.length > 12) return [];
  const targets = [];
  try {
    const base = realpathSync.native(root);
    for (const value of names) {
      if (
        typeof value !== 'string' ||
        !value ||
        value.length > 1800 ||
        /[\x00-\x1f]/.test(value) ||
        value.split(/[\\/]/).includes('..')
      )
        return [];
      const full = path.resolve(base, value),
        rel = path.relative(base, full);
      if (!rel || path.isAbsolute(rel) || rel === '..' || rel.startsWith('..' + path.sep)) return [];
      const parts = rel.split(path.sep);
      let at = base;
      if (
        parts.some(
          (p) => /[. ]$|[:<>"|?*]/.test(p) || /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(p),
        )
      )
        return [];
      for (const part of parts) {
        at = path.join(at, part);
        try {
          const st = lstatSync(at);
          if (
            st.isSymbolicLink() ||
            path.relative(at, realpathSync.native(at)) !== '' ||
            (at === full ? !st.isFile() || st.nlink !== 1 : !st.isDirectory())
          )
            return [];
        } catch (e) {
          if (e.code === 'ENOENT') break;
          throw e;
        }
      }
      targets.push(parts.join('/'));
    }
  } catch {
    return [];
  }
  return targets;
}
export async function runChatClient(o) {
  const { provider, exe, lease, bridge, signal, settings, prompt, reference, env = process.env } = o;
  const cwd = path.join(lease.dir, 'client');
  await mkdir(cwd, { mode: 0o700 });
  const config = path.join(lease.dir, 'chat-bridge.json');
  await writeFile(
    config,
    JSON.stringify({
      url: bridge.url,
      key: bridge.key,
      readOnly: o.readOnly,
      ...(o.allowEditProposals && { allowEditProposals: true }),
      allowIsolatedRun: o.allowIsolatedRun === true,
      allowRecordCount: o.allowRecordCount === true,
      largeProject: o.largeProject === true,
      wire: 4,
    }),
    {
      mode: 0o600,
      flag: 'wx',
    },
  );
  const server = { command: process.execPath, args: [toolServer, config] };
  let args;
  if (provider === 'codex') {
    const flags = disabled.flatMap((f) => ['-c', 'features.' + f + '=false']);
    const configured = JSON.parse(
      (
        await command(exe, [...flags, 'mcp', 'list', '--json'], { cwd, env, signal, timeout: 16000 })
      ).toString(),
    );
    if (!Array.isArray(configured))
      throw Error('Could not verify the installed Codex tool configuration.');
    args = [
      'app-server',
      '--listen',
      'stdio://',
      ...flags,
      ...disableOtherServers(configured, 'tracecode_chat'),
      '-c',
      'web_search="disabled"',
      '-c',
      'mcp_servers.tracecode_chat.command=' + JSON.stringify(server.command),
      '-c',
      'mcp_servers.tracecode_chat.args=' + JSON.stringify(server.args),
      '-c',
      'mcp_servers.tracecode_chat.enabled=true',
      '-c',
      'mcp_servers.tracecode_chat.required=true',
      '-c',
      'mcp_servers.tracecode_chat.default_tools_approval_mode="approve"',
      '-c',
      'mcp_servers.tracecode_chat.tool_timeout_sec=735',
    ];
  } else {
    args = [
      '-p',
      '--verbose',
      '--input-format',
      'stream-json',
      '--output-format',
      'stream-json',
      '--include-partial-messages',
      '--no-session-persistence',
      '--disable-slash-commands',
      '--strict-mcp-config',
      '--mcp-config',
      JSON.stringify({ mcpServers: { tracecode_chat: server } }),
      '--tools',
      '',
      '--allowedTools',
      'mcp__tracecode_chat__*',
      '--permission-prompt-tool',
      'stdio',
      '--settings',
      '{"disableAllHooks":true}',
      ...settingsArgs(provider, { ...settings, mode: 'default' }),
    ];
  }
  signal.throwIfAborted();
  const child = spawn(exe, args, {
    cwd,
    env: { ...env, ...(provider === 'claude' && { ENABLE_TOOL_SEARCH: 'false' }) },
    windowsHide: true,
    shell: false,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const closed = new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', resolve);
  });
  const reader = createInterface({ input: child.stdout });
  let stderr = '',
    sequence = 0,
    err,
    complete = false,
    completedTurn = false,
    providerCode = 'unspecified',
    thread,
    turn,
    lines = 0,
    liveText = '',
    openItem = '',
    exiting = false,
    lastPublic = '';
  const pending = new Map(),
    delivered = new Set(),
    published = new Set(),
    requests = new Set(),
    changeTargets = new Map();
  const send = (v) => {
    if (!exiting && !child.stdin.destroyed) child.stdin.write(JSON.stringify(v) + '\n');
  };
  const rpc = (method, params) =>
    new Promise((resolve, reject) => {
      const id = ++sequence;
      pending.set(id, { resolve, reject });
      send({ id, method, params });
    });
  const stop = () => {
    exiting = true;
    reader.close();
    child.stdin.destroy();
    child.kill();
  };
  const abort = () => stop();
  signal.addEventListener('abort', abort, { once: true });
  if (signal.aborted) stop();
  let timeout;
  const touch = () => {
    clearTimeout(timeout);
    timeout = setTimeout(() => {
      err = 'The assistant took too long to reply.';
      stop();
    }, 15 * 60000);
    timeout.unref();
  };
  const text = (id, value) => {
    const words = safeMessage(value);
    if (delivered.has(id) || !words.trim() || (id === 'result' && words === lastPublic)) return;
    delivered.add(id);
    lastPublic = words;
    liveText = '';
    o.draft('');
    o.text(words);
  };
  const seenMedia = (id, fn) => {
    if (published.has(id)) return;
    published.add(id);
    fn();
  };
  async function codexRequest(e) {
    let result;
    if (
      e.method === 'item/commandExecution/requestApproval' ||
      e.method === 'item/fileChange/requestApproval'
    ) {
      const files = e.method === 'item/fileChange/requestApproval',
        names = changeTargets.get(e.params?.itemId),
        targets = files ? clientFileTargets(cwd, names) : [];
      const ok = await o.permission({
        provider,
        kind: e.method.includes('commandExecution') ? 'command' : 'files',
        tool: e.method,
        command: e.params?.command,
        reason: e.params?.reason,
        cwd: e.params?.cwd,
        shell: typeof e.params?.shell === 'string' ? e.params.shell : undefined,
        targetScope: 'private-client',
        targets,
        grantRoot: e.params?.grantRoot,
      });
      const valid =
        ok &&
        (!files ||
          (targets.length > 0 &&
            JSON.stringify(targets) === JSON.stringify(clientFileTargets(cwd, names))));
      result = { decision: valid ? 'accept' : 'decline' };
    } else if (e.method === 'item/permissions/requestApproval') {
      // Broad native permission profiles are never substituted for a scoped chat action.
      o.notice(
        'The assistant requested broader access. It can request a specific action in this conversation.',
      );
      result = { permissions: {}, scope: 'turn' };
    } else if (e.method === 'item/tool/requestUserInput') {
      const answers = {};
      for (const q of (e.params?.questions ?? []).slice(0, 4)) {
        const value = await o.question(q.question, q.options?.map((a) => a.label) ?? []);
        answers[q.id] = { answers: value ? [value] : [] };
      }
      result = { answers };
    } else if (e.method === 'mcpServer/elicitation/request') {
      const p = e.params ?? {};
      if (p.serverName !== 'tracecode_chat' || p.mode === 'url') {
        result = { action: 'decline', content: null };
      } else {
        const ok = await o.permission({
          provider,
          kind: 'tool',
          tool: p.serverName,
          reason: p.message,
          metadata: p._meta,
        });
        const fields = Object.entries(p.requestedSchema?.properties ?? {});
        let content = {};
        if (ok)
          for (const [key, schema] of fields.slice(0, 6)) {
            if (/always|persist|remember|session|global|turn/i.test(key)) {
              if (schema.type === 'boolean') content[key] = false;
              else {
                content = null;
                break;
              }
            } else if (
              schema.type === 'boolean' &&
              /^(?:approve|accept|confirm|allow|approved)$/i.test(key)
            )
              content[key] = true;
            else if (schema.enum?.includes('accept')) content[key] = 'accept';
            else if (schema.enum?.includes('approve')) content[key] = 'approve';
            else if (schema.type === 'string')
              content[key] = await o.question(schema.title ?? p.message, schema.enum ?? []);
            else {
              content = null;
              break;
            }
          }
        result = { action: ok && content ? 'accept' : 'decline', content: ok ? content : null };
      }
    } else {
      send({ id: e.id, error: { code: -32601, message: 'Unsupported desktop request' } });
      return;
    }
    send({ id: e.id, result });
  }
  async function event(e) {
    if (provider === 'codex') {
      if ('id' in e) {
        if (e.method) {
          if (requests.has(e.id)) return;
          requests.add(e.id);
          await codexRequest(e);
          return;
        }
        const wait = pending.get(e.id);
        if (wait) {
          pending.delete(e.id);
          e.error
            ? wait.reject(Error(e.error.message ?? 'Client request failed'))
            : wait.resolve(e.result);
        }
        return;
      }
      const p = e.params ?? {},
        item = p.item;
      if (thread && p.threadId && p.threadId !== thread) return;
      if (e.method === 'item/started' && item?.type === 'fileChange')
        changeTargets.set(
          item.id,
          (item.changes ?? []).flatMap((c) =>
            c.kind?.move_path || c.kind?.movePath
              ? [c.path, c.kind.move_path ?? c.kind.movePath]
              : [c.path],
          ),
        );
      if (e.method === 'item/started' && publicAgentItem(item)) {
        openItem = item.id;
        liveText = '';
      }
      if (e.method === 'item/agentMessage/delta' && p.itemId === openItem) {
        liveText = safeMessage(liveText + String(p.delta ?? ''));
        o.draft(liveText);
      }
      if (e.method === 'item/completed' && publicAgentItem(item)) {
        text(item.id, item.text);
        openItem = '';
      }
      if (e.method === 'item/completed' && item?.type === 'imageGeneration') {
        if (item.savedPath) seenMedia(item.id, () => o.generated(item.savedPath, cwd));
        else if (typeof item.result === 'string')
          seenMedia(item.id, () => o.inline('image/png', item.result, 'Generated image.png'));
      }
      if (e.method === 'item/completed' && item?.id === openItem && !publicAgentItem(item)) {
        openItem = '';
        liveText = '';
        o.draft('');
      }
      if (e.method === 'turn/completed') {
        if (turn && p.turn?.id && turn !== p.turn.id) return;
        completedTurn = true;
        providerCode = clientErrorKind(p.turn?.error?.codexErrorInfo);
        const answer = completedAnswer(p.turn);
        if (answer) text(answer.id, answer.text);
        turn = p.turn?.id ?? turn;
        complete = p.turn?.status === 'completed';
        if (!complete) err = p.turn?.error?.message ?? 'Turn interrupted';
        stop();
      }
      return;
    }
    if (e.type === 'control_request') {
      if (requests.has(e.request_id)) return;
      requests.add(e.request_id);
      const r = e.request ?? {};
      if (r.subtype !== 'can_use_tool') {
        send({
          type: 'control_response',
          response: {
            subtype: 'error',
            request_id: e.request_id,
            error: 'Unsupported desktop control',
          },
        });
        return;
      }
      let response;
      if (r.tool_name === 'AskUserQuestion') {
        const answers = {};
        for (const q of (r.input?.questions ?? []).slice(0, 4))
          answers[q.question] = await o.question(q.question, q.options?.map((v) => v.label) ?? []);
        response = { behavior: 'allow', updatedInput: { ...r.input, answers } };
      } else {
        const ok = await o.permission({
          provider,
          kind: typeof r.input?.command === 'string' ? 'command' : 'tool',
          tool: r.tool_name,
          command: r.input?.command,
          reason: r.input?.description ?? r.description,
          metadata: { tool_name: r.tool_name, tool_params: r.input },
          targets: [r.input?.file_path ?? r.input?.file].filter(Boolean),
        });
        response = ok
          ? { behavior: 'allow', updatedInput: r.input }
          : { behavior: 'deny', message: 'The user did not authorize this action.' };
      }
      send({
        type: 'control_response',
        response: { subtype: 'success', request_id: e.request_id, response },
      });
      return;
    }
    if (e.type === 'control_cancel_request') {
      o.cancelQuestion?.();
      return;
    }
    if (e.type === 'assistant') {
      const content = e.message?.content ?? [],
        mixed = content.some((b) => b.type === 'tool_use' || b.type === 'server_tool_use');
      const words = content
        .filter((b) => b.type === 'text' && typeof b.text === 'string')
        .map((b) => b.text)
        .join('\n\n');
      if (!mixed && words) text(e.message.id ?? 'message-' + lines, words);
      for (const [i, b] of content.entries())
        if (b.source?.type === 'url' && ['image', 'document', 'audio', 'video'].includes(b.type))
          seenMedia((e.message.id ?? 'assistant') + '/' + i, () => o.remote(b.source.url, b.title));
      for (const [i, b] of content.entries())
        if (['image', 'document', 'audio', 'video'].includes(b.type) && b.source?.type === 'base64')
          seenMedia((e.message.id ?? 'assistant') + '/' + i, () =>
            o.inline(b.source.media_type, b.source.data, b.title),
          );
    }
    if (e.type === 'result') {
      complete = e.subtype === 'success' && !e.is_error;
      if (complete)
        text('result', typeof e.result === 'string' && e.result.trim() ? e.result : liveText);
      else err = e.result ?? 'Client could not finish';
      stop();
    }
  }
  const jobs = new Set();
  reader.on('line', (line) => {
    if (++lines > 70000 || line.length > 90 * 1024 * 1024) {
      err = 'Assistant response exceeded the supported size.';
      stop();
      return;
    }
    let e;
    try {
      e = JSON.parse(line);
    } catch {
      return;
    }
    touch();
    const job = event(e).catch((ex) => {
      err = ex.message;
      stop();
    });
    jobs.add(job);
    job.finally(() => jobs.delete(job));
  });
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (s) => {
    stderr = (stderr + s).slice(-2400);
  });
  child.stdin.on('error', () => {});
  const ended = closed.finally(() => {
    for (const v of pending.values()) v.reject(Error('The assistant disconnected.'));
    pending.clear();
  });
  ended.catch(() => {});
  touch();
  try {
    if (provider === 'codex') {
      await rpc('initialize', {
        clientInfo: { name: 'tracecode', title: 'TraceCode', version: '1' },
        capabilities: {},
      });
      send({ method: 'initialized', params: {} });
      const r = await rpc('thread/start', {
        cwd,
        ephemeral: true,
        sandbox: 'read-only',
        approvalPolicy: 'on-request',
        approvalsReviewer: 'user',
        ...(settings.model && { model: settings.model }),
        developerInstructions: o.instructions,
      });
      thread = r.thread.id;
      const input = [{ type: 'text', text: prompt }];
      for (const visual of await localVisuals(cwd, visualInputs(reference, o.selectedVisuals))) {
        if (visual.label) input.push({ type: 'text', text: 'Captured project file · ' + visual.label });
        input.push({ type: 'localImage', path: visual.file });
      }
      const res = await rpc('turn/start', {
        threadId: thread,
        input,
        ...(settings.effort && { effort: settings.effort }),
      });
      turn = res.turn?.id;
    } else {
      const content = [{ type: 'text', text: o.instructions + '\n\n' + prompt }];
      content.push(...visualBlocks(visualInputs(reference, o.selectedVisuals)));
      send({
        type: 'user',
        message: { role: 'user', content },
        parent_tool_use_id: null,
        session_id: '',
      });
    }
    await ended;
    signal.throwIfAborted();
    if (!complete || err) throw Error(failMessage(String(err || stderr), providerCode));
    return { complete };
  } catch (e) {
    signal.throwIfAborted();
    throw Error(failMessage(String(err || stderr || e.message), providerCode));
  } finally {
    clearTimeout(timeout);
    signal.removeEventListener('abort', abort);
    stop();
    await closed.catch(() => {});
    if (provider === 'codex' && transport.hasSubscribers)
      transport.publish({
        provider,
        completedTurn,
        complete: complete && !err && !signal.aborted,
        category: signal.aborted ? 'cancelled' : providerCode,
        publicMessages: delivered.size,
        exitCode: child.exitCode,
      });
  }
}
