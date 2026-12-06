import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import os from 'node:os';
import { snapshotProject } from '../lib/studio/snapshot.js';
import { buildSelection } from '../lib/coding/selection.js';
import { findClient } from '../lib/coding/providers.js';
import { ChatDesk } from '../lib/coding/chat.js';
import { ProjectVersions } from '../lib/coding/versions.js';
import { RequestHistory } from '../lib/coding/request-history.js';
import { chatEndpoint, seedActionProject, finalLimits, finalLabels } from './chat-endpoint.js';
const root = await mkdtemp(path.join(os.tmpdir(), 'tracecode-chat-clients-')),
  endpoint = await chatEndpoint({
    actionProject: (p) => path.join(root, p, 'Orbital survey'),
    selectedRange: true,
    inspections: process.env.TRACECODE_TEST_INSPECTIONS === '1',
  });
const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j2eEAAAAASUVORK5CYII=',
  'base64',
);
const base = Object.fromEntries(
  Object.entries(process.env).filter(([k]) =>
    /^(PATH|PATHEXT|SystemRoot|WINDIR|COMSPEC|TEMP|TMP|PROGRAMFILES(?:\(X86\))?|PROGRAMDATA|USERPROFILE|APPDATA|LOCALAPPDATA|PROCESSOR_ARCHITECTURE|NUMBER_OF_PROCESSORS|LANG|SHELL|SystemDrive)$/i.test(
      k,
    ),
  ),
);
try {
  for (const provider of process.argv.slice(2).length ? process.argv.slice(2) : ['codex', 'claude']) {
    const home = path.join(root, provider),
      project = path.join(home, 'Orbital survey'),
      state = path.join(home, 'state');
    await mkdir(project, { recursive: true });
    await seedActionProject(project);
    await writeFile(path.join(project, 'orbit.png'), png);
    await writeFile(path.join(project, 'app.js'), 'export const orbit = true;');
    const snapshot = await snapshotProject(project),
      p = { id: 'fixture-' + provider, snapshot },
      history = new RequestHistory(state),
      versions = new ProjectVersions(p, state, 'http://127.0.0.1');
    const chat = new ChatDesk(history);
    const prepared = {
      task: 'Add the orbit welcome message and issue a secure recovery token, then send the orbit preview.',
      packet: buildSelection(p, { kind: 'source', file: 'limits.ts', line: 461 }),
    };
    const env = {
      ...base,
      HOME: home,
      CODEX_HOME: home,
      CLAUDE_CONFIG_DIR: home,
      OPENAI_API_KEY: 'local-fixture',
      ANTHROPIC_API_KEY: 'local-fixture',
      OPENAI_BASE_URL: endpoint.url + '/v1',
      ANTHROPIC_BASE_URL: endpoint.url,
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
      DISABLE_TELEMETRY: '1',
      DISABLE_AUTOUPDATER: '1',
      ENABLE_TOOL_SEARCH: 'false',
    };
    await writeFile(
      path.join(home, 'config.toml'),
      'model="gpt-5.5"\nmodel_provider="fixture"\n[model_providers.fixture]\nname="Local fixture"\nbase_url=' +
        JSON.stringify(endpoint.url + '/v1') +
        '\nwire_api="responses"\nsupports_websockets=false\nenv_key="OPENAI_API_KEY"\n[mcp_servers.tracecode_chat]\ncommand="node"\n[mcp_servers.tracecode_chat.tools.share_media]\napproval_mode="prompt"\n',
    );
    const id = randomUUID();
    try {
      await chat.start({
        p,
        provider,
        exe: findClient(provider),
        settings: {
          model: provider === 'codex' ? 'gpt-5.5' : 'sonnet',
          effort: 'medium',
          mode: 'default',
        },
        prepared,
        requestId: id,
        env,
        versionStore: () => versions,
      });
      const deadline = Date.now() + 70000;
      let permission;
      while (Date.now() < deadline && chat.active) {
        const r = chat.state(p, provider).turns.at(-1);
        const b = r.blocks.find((b) => b.kind === 'permission' && b.phase === 'waiting');
        if (b) {
          permission = b;
          chat.decide(p, id, b.id, ['Allow a project tool', 'Share an attachment'].includes(b.title));
        }
        await new Promise((r) => setTimeout(r, 80));
      }
      const r = chat.state(p, provider).turns.at(-1);
      console.log(
        JSON.stringify({
          provider,
          phase: r.phase,
          notice: r.notice,
          publicBlocks: r.blocks.map((b) => b.kind),
          authRulesConfirmed: ['heldToken', 'heldHash', 'heldLog'].filter((k) =>
            endpoint.seen.some((e) => e.provider === provider && e[k]),
          ).length,
          nativeExplanations: endpoint.seen.filter((e) => e.provider === provider && e.explanation)
            .length,
        }),
      );
      assert.equal(r.phase, 'complete');
      if (process.env.TRACECODE_TEST_INSPECTIONS === '1') {
        assert.ok(
          endpoint.seen.some((e) => e.provider === provider && e.verifiedTools && e.verifiedSandbox),
        );
        assert.equal(
          r.blocks.filter((b) => b.kind === 'permission').length,
          provider === 'codex' ? 2 : 1,
        );
        console.log(
          provider +
            ' received the offline tool inventory and real verification output without an extra permission prompt.',
        );
      }
      assert.equal(await readFile(path.join(project, 'limits.ts'), 'utf8'), finalLimits);
      assert.ok(endpoint.seen.some((e) => e.provider === provider && e.sparseResult));
      assert.equal(await readFile(path.join(project, 'labels.ts'), 'utf8'), finalLabels);
      assert.ok(endpoint.seen.some((e) => e.provider === provider && e.relocated));
      const link = r.blocks.flatMap((b) => b.sources ?? []).find((s) => s.file === 'labels.ts');
      assert.ok(link?.citation);
      assert.equal(r.sourceProofs, undefined);
      const proof = chat.history.lookup(p, id).sourceProofs.find((p) => p.id === link.citation);
      assert.ok(proof.variants[0].lines.some((l) => l.text.includes('Orbit ready')));
      assert.ok(endpoint.seen.some((e) => e.provider === provider && e.heldKey));
      assert.ok(
        endpoint.seen.some(
          (e) => e.provider === provider && e.receivedSecurityBrief && e.recoveryGuidance,
        ),
      );
      assert.ok(!r.blocks.some((b) => b.kind === 'notice' && b.text.includes('held a proposed edit')));
      for (const held of ['heldToken', 'heldHash', 'heldLog'])
        assert.ok(
          endpoint.seen.some((e) => e.provider === provider && e[held]),
          held,
        );
      assert.equal(
        await readFile(path.join(project, 'access.ts'), 'utf8'),
        'export const recoveryToken = crypto.randomUUID();',
      );
      assert.ok(permission);
      if (provider === 'codex') {
        assert.ok(
          endpoint.seen.some((e) => e.explanation),
          'The preferred assistant explained its native permission request',
        );
        assert.ok(r.blocks.some((b) => b.kind === 'permission' && b.phase === 'allowed'));
      }
      assert.ok(r.blocks.some((b) => b.phase === 'declined'));
      assert.ok(r.blocks.some((b) => b.kind === 'media' && b.caption === 'Orbit preview'));
      assert.ok(
        r.blocks.some((b) => b.kind === 'text' && b.text.includes('observatory welcome is ready')),
      );
      assert.equal(await readFile(path.join(project, 'welcome.txt'), 'utf8'), 'Welcome to the orbit.');
      assert.ok(r.version.count >= 1);
      const compared = await versions.work('diff', {
        request: r.id,
        left: r.version.base,
        right: r.version.outcome,
      });
      assert.deepEqual(Object.fromEntries(compared.rows.map((x) => [x.file, x.attribution])), {
        'access.ts': 'confirmed',
        'limits.ts': 'mixed',
        'labels.ts': 'mixed',
        'welcome.txt': 'confirmed',
      });
      assert.ok(!JSON.stringify(r).includes('explanation_required'));
      assert.equal(chat.history.list(p, provider).turns.at(-1).id, id);
    } finally {
      await chat.stop();
      await versions.close();
      history.close();
      await snapshot.close();
    }
  }
} finally {
  await endpoint.close();
  await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 180 });
}
