import { readFile, mkdir, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { gunzipSync, zstdDecompressSync } from 'node:zlib';
import { emitClaude, emitCodex } from './provider-streams.js';
const flatten = (tools, ns = '') =>
  (tools ?? []).flatMap((t) => [{ name: t.name ?? t.type, ns }, ...flatten(t.tools, t.name ?? ns)]);
export const originalLimits = Array.from(
  { length: 900 },
  (_, i) => 'export const limit' + i + ' = ' + i + ';',
).join('\n');
const independentHeader = '// Independent editor\n';
export const finalLimits =
  independentHeader + originalLimits.replace('limit460 = 460', 'limit460 = 461');
const labels = '// catalog 1\n' + 'x'.repeat(670) + ' | caption=Orbit ready | owner=A;\n';
const inspectedLabels = labels.replace('catalog 1', 'catalog 2');
const concurrentLabels = inspectedLabels.replace('owner=A', 'owner=B');
export const finalLabels = concurrentLabels.replace('Orbit ready', 'Orbit launched');
export async function seedActionProject(root) {
  await writeFile(path.join(root, 'labels.ts'), labels);
  await mkdir(path.join(root, 'checks', 'tools'), { recursive: true });
  await writeFile(path.join(root, 'limits.ts'), originalLimits);
  await writeFile(
    path.join(root, 'checks', 'package.json'),
    JSON.stringify({ name: 'preview-check', scripts: { preview: 'sh tools/report.sh' } }),
  );
  await writeFile(
    path.join(root, 'checks', 'tools', 'report.sh'),
    "pwd\nprintf 'checked' > preview.txt\ncat preview.txt\nprintf '\\nTerminal report ready\\nAuthorization: Bearer cedar-native-fixture\\n'\n",
  );
}
export async function chatEndpoint({
  externalCommand = false,
  gallery = false,
  versions,
  repeatVersions = false,
  reasoning = false,
  actionProject,
  selectedRange = false,
  inspections = false,
} = {}) {
  let releaseRepeat;
  const repeatGate = new Promise((resolve) => {
    releaseRepeat = resolve;
  });
  const progress = new Map(),
    seen = [];
  const server = createServer(async (req, res) => {
    try {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      let data = Buffer.concat(chunks);
      if (req.headers['content-encoding'] === 'gzip') data = gunzipSync(data);
      if (req.headers['content-encoding'] === 'zstd') data = zstdDecompressSync(data);
      const body = data.length ? JSON.parse(data) : {};
      if (req.url.includes('count_tokens')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{"input_tokens":15}');
        return;
      }
      const provider = req.url.includes('/responses')
        ? 'codex'
        : req.url.includes('/messages')
          ? 'claude'
          : null;
      if (!provider) {
        res.writeHead(404);
        res.end('{}');
        return;
      }
      const history = JSON.stringify(body.messages ?? body.input ?? []),
        st = progress.get(provider) ?? { step: 0, calls: 0 };
      if (history.includes('explaining a pending permission request')) {
        const reply = JSON.stringify({
          what: 'Share the requested preview in the conversation.',
          why: 'You asked to see the result of this change.',
          effect: 'One project attachment will be available to view and save.',
        });
        seen.push({ provider, explanation: true });
        if (provider === 'claude') emitClaude(res, null, {}, 1, reply);
        else emitCodex(res, null, '', reply);
        return;
      }
      if (repeatVersions && history.includes('Explain how the buttons work.')) {
        emitCodex(res, null, '', 'The button advances the survey.');
        return;
      }
      if (reasoning && history.includes('What should I check after that change?')) {
        const paired = reasoning === 'outcomes';
        const checked = paired
          ? /Recorded connections[\s\S]*Try [^\\\n]*Check bearing/.test(history) &&
            history.includes('earlier HTTP 200') &&
            history.includes('resulting HTTP 503')
          : /Recorded connections[\s\S]*Try [^\\\n]*Advance orbit/.test(history) &&
            history.includes('saved workflow step 1');
        const source = await readFile(path.join(versions, 'index.html'), 'utf8');
        const line = source.split(/\r?\n/).findIndex((l) => l.includes('>Launch orbit<')) + 1;
        const reply =
          checked && line && history.includes('Launch orbit')
            ? (paired
                ? 'Compare the recorded responses'
                : 'Replay Advance orbit to check the updated label') +
              ' in index.html:' +
              line +
              '.'
            : 'The request did not carry the recorded check and current edit.';
        seen.push({ provider, reasoning: checked && line > 0 });
        if (provider === 'claude') emitClaude(res, null, {}, 1, reply);
        else emitCodex(res, null, '', reply);
        return;
      }
      progress.set(provider, st);
      st.calls++;
      const tools = [
        ...flatten(body.tools),
        ...flatten(
          (body.input ?? [])
            .filter((t) => t.type === 'tool_search_output' || t.type === 'additional_tools')
            .flatMap((t) => t.tools ?? []),
        ),
      ];
      const observed = history.match(
        /[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}/gi,
      );
      const reqs = [
        ...(inspections
          ? [
              ['inspect_tools', { names: ['node', 'chromium'] }],
              [
                'verify_javascript',
                {
                  code: "const assert=require('node:assert/strict'); assert.equal(12*2,24); console.log('Verified two rounds of the orbit');",
                },
              ],
            ]
          : []),
        ...(actionProject
          ? [
              [
                'write_file',
                {
                  file: 'welcome.txt',
                  expectedHash: 'new',
                  text: ['gh', 'p_', 'Db72'.repeat(9)].join(''),
                },
              ],
            ]
          : []),
        ['write_file', { file: 'welcome.txt', expectedHash: 'new', text: 'Welcome to the orbit.' }],
        ...(actionProject
          ? [
              [
                'write_file',
                {
                  file: 'access.ts',
                  expectedHash: 'new',
                  text: 'export const recoveryToken = Math.random().toString(36);',
                },
              ],
              [
                'write_file',
                {
                  file: 'access.ts',
                  expectedHash: 'new',
                  text: 'import {createHash} from "node:crypto"; export function hashPassword(password){return createHash("sha256").update(password).digest("hex");}',
                },
              ],
              [
                'write_file',
                {
                  file: 'access.ts',
                  expectedHash: 'new',
                  text: 'export function diagnostic(request){console.warn(request.headers.authorization);}',
                },
              ],
              [
                'write_file',
                {
                  file: 'access.ts',
                  expectedHash: 'new',
                  text: 'export const recoveryToken = crypto.randomUUID();',
                },
              ],
              ['search_project', { text: 'Orbit ready', path: 'labels.ts' }],
              [
                'replace_match',
                {
                  match:
                    [
                      ...history
                        .replace(/\\+(?=")/g, '')
                        .matchAll(/"(tc_match_[a-f0-9]{24}|m[A-Za-z0-9_-]{16})"/g),
                    ].at(-1)?.[1] ?? '',
                  text: 'Orbit launched',
                },
              ],
              ...(!selectedRange ? [['read_file', { file: 'limits.ts', line: 461, lines: 1 }]] : []),
              [
                'edit_lines',
                {
                  file: 'limits.ts',
                  base: selectedRange
                    ? 'selection'
                    : createHash('sha256').update(originalLimits).digest('hex'),
                  edits: [{ first: 461, last: 461, lines: ['export const limit460 = 461;'] }],
                },
              ],
            ]
          : []),
        ...(actionProject
          ? [['run_command', { argv: ['sh', '-c', 'grep -Fn Welcome welcome.txt | head -n 1'] }]]
          : []),
        [
          'run_command',
          actionProject
            ? { argv: ['npm', '--prefix', 'checks', '--silent', 'run', 'preview'] }
            : externalCommand
              ? { argv: ['node', '-p', 'process.cwd()'] }
              : { argv: ['pwd'], requestPermission: true },
        ],
        [
          'explain_action',
          {
            proposal: observed?.at(-1),
            what: actionProject
              ? 'Make a preview report in the temporary project copy.'
              : 'Check the project folder used for this preview.',
            why: 'I want to verify that the preview will use your selected project.',
            effect: actionProject
              ? 'The check writes a small report in the isolated copy. Your working files stay as they are.'
              : 'This reads the temporary folder location. It will not change your project.',
          },
        ],
        ['share_media', { file: 'orbit.png', caption: 'Orbit preview' }],
        ...(gallery
          ? [
              ['share_media', { file: 'motion.webm', caption: 'Motion study' }],
              ['share_media', { file: 'tone.wav', caption: 'Audio sample' }],
              ['share_media', { file: 'notes.txt', caption: 'Release notes' }],
            ]
          : []),
      ];
      let versionWord;
      if (versions) {
        if (st.finished) {
          st.step = 0;
          st.calls = 1;
          st.finished = false;
          st.later = true;
        }
        if (repeatVersions && st.later) await repeatGate;
        versionWord = st.later && !repeatVersions ? 'Start orbit' : 'Launch orbit';
        if (!st.step) {
          const input = await readFile(path.join(versions, 'index.html'), 'utf8');
          st.edit = {
            file: 'index.html',
            expectedHash: createHash('sha256').update(input).digest('hex'),
            text:
              repeatVersions && st.later
                ? input.replace('<h1>Orbital survey</h1>', '<h1>Launch orbit</h1>')
                : input.replaceAll(st.later ? 'Launch orbit' : 'Advance orbit', versionWord),
          };
        }
        const edit = ['write_file', st.edit];
        reqs.splice(0, reqs.length, edit);
        if (!st.later)
          reqs.push([
            'write_file',
            {
              file: '.qa/result.svg',
              expectedHash: 'new',
              text: '<svg xmlns="http://www.w3.org/2000/svg" width="540" height="80"><text x="10" y="40">Orbit</text></svg>',
            },
          ]);
      }
      let action,
        params = {},
        search = false,
        code;
      if (st.step < reqs.length && st.calls < 44) {
        const [want, input] = reqs[st.step];
        const found = tools.find((t) => t.name.endsWith(want));
        if (found) {
          action = found;
          params = input;
          st.step++;
        } else if (
          provider === 'codex' &&
          tools.some((t) => t.ns === 'functions' && t.name === 'exec')
        ) {
          action = { ns: 'functions', name: 'exec' };
          code =
            'text((await tools.mcp__tracecode_chat__' +
            want +
            '(' +
            JSON.stringify(input) +
            ')).content)';
          st.step++;
        } else if (provider === 'codex' && tools.some((t) => t.name === 'tool_search')) {
          search = true;
          params = { query: 'tracecode_chat ' + want };
        }
      }
      if (
        actionProject &&
        !versions &&
        !st.adjusted &&
        reqs[st.step - 1]?.[0] === 'edit_lines' &&
        action
      ) {
        const file = path.join(actionProject(provider), 'limits.ts');
        if ((await readFile(file, 'utf8')) !== originalLimits)
          throw Error('Unexpected fixture revision');
        await writeFile(file, independentHeader + originalLimits);
        st.adjusted = true;
      }
      if (actionProject && !versions && action) {
        const kind = reqs[st.step - 1]?.[0];
        if (kind === 'search_project')
          await writeFile(path.join(actionProject(provider), 'labels.ts'), inspectedLabels);
        if (kind === 'replace_match')
          await writeFile(path.join(actionProject(provider), 'labels.ts'), concurrentLabels);
      }
      seen.push({
        provider,
        verifiedTools: history.includes('/usr/local/bin/node') && history.includes('offline runtime'),
        verifiedSandbox:
          history.includes('Verified two rounds of the orbit') &&
          history.includes('isolated verification'),
        relocated: history.includes('characters') && history.includes('alignment'),
        heldKey: /"status":"revise_edit","saved":false,"checks":\[\{"rule":"service-key"/.test(
          history.replace(/\\+(?=")/g, ''),
        ),
        heldToken: history.includes('predictable-token') && history.includes('revise_edit'),
        heldHash: history.includes('password-digest') && history.includes('revise_edit'),
        heldLog: history.includes('credential-log') && history.includes('revise_edit'),
        receivedSecurityBrief: history.includes('Local security guidance'),
        recoveryGuidance: history.includes('cryptographically secure randomness for access tokens'),
        sparseResult: history.includes('editedRanges') && history.includes('rebased'),
        model: body.model,
        step: st.step,
        call: st.calls,
        tool: action?.name,
        search,
        offered: tools.map((t) => t.name),
        proposalReturned: history.includes('explanation_required'),
        denied: history.includes('This action did not run'),
        terminalRead: history.includes('1:Welcome to the orbit.') && history.includes('read-only'),
        protectedReport:
          history.includes('Terminal report ready') &&
          history.includes('[redacted]') &&
          !history.includes('cedar-native-fixture'),
        ran: actionProject
          ? history.includes('Terminal report ready') && history.includes('workingCopy')
          : history.includes('workingCopy') && history.includes('/work'),
        received: history.includes('orbit'),
      });
      if (!action && !search) st.finished = true;
      const reply = versions
        ? 'Changed the ' +
          (repeatVersions && st.later ? 'selected heading' : 'button') +
          ' to ' +
          versionWord +
          '.'
        : 'The observatory welcome is ready. I’ve shared the preview with you.' +
          (actionProject ? ' I updated the caption in labels.ts:2.' : '');
      if (provider === 'claude') emitClaude(res, action?.name, params, st.calls, reply);
      else
        emitCodex(
          res,
          search
            ? { search, params }
            : action
              ? {
                  name: action.name,
                  namespace: action.ns,
                  params,
                  code,
                  callId: 'call_chat_' + st.calls,
                }
              : null,
          '',
          reply,
        );
    } catch {
      if (!res.headersSent) res.writeHead(400);
      res.end('{}');
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return {
    url: 'http://127.0.0.1:' + server.address().port,
    seen,
    releaseRepeat,
    close: () =>
      new Promise((r) => {
        releaseRepeat();
        server.close(r);
        server.closeAllConnections();
      }),
  };
}
