import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { ChatDesk } from '../lib/coding/chat.js';
import { ChatWorkspace } from '../lib/coding/chat-workspace.js';
import { RequestHistory } from '../lib/coding/request-history.js';
import { ProjectVersions } from '../lib/coding/versions.js';
import { ProjectBriefs } from '../lib/coding/task-briefs.js';
import { snapshotProject } from '../lib/studio/snapshot.js';
import { canOfferFollowupEdit, requestAccess } from '../lib/coding/request-language.js';

const follow =
  'Report late arrivals separately from diversions and keep passenger names out of the dashboard.';
test('a prior managed edit permits a proposed follow-up only through the real one-use decision', async () => {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'tc-reviewed-followup-'));
  let snap, briefs, history, versions, decision;
  const trace = [];
  try {
    const root = path.join(temp, 'project');
    await fs.mkdir(root);
    const file = path.join(root, 'board.js');
    await fs.writeFile(file, 'export const status = 0;\n');
    snap = await snapshotProject(root);
    const project = { id: 'trains', snapshot: snap };
    briefs = new ProjectBriefs(project);
    history = new RequestHistory(temp);
    versions = new ProjectVersions(project, temp, 'http://127.0.0.1');
    let mode = 'seed';
    const desk = new ChatDesk(history, {
      client: async (o) => {
        const invoke = async (tool, args) => {
          const result = await fetch(o.bridge.url, {
            method: 'POST',
            headers: { authorization: 'Bearer ' + o.bridge.key, 'content-type': 'application/json' },
            body: JSON.stringify({ tool, args }),
          });
          return { status: result.status, ...(await result.json()) };
        };
        trace.push({ mode, readOnly: o.readOnly, offer: !!o.allowEditProposals });
        if (mode === 'seed') {
          const read = (await invoke('read_file', { file: 'board.js' })).value;
          assert(
            (
              await invoke('edit_lines', {
                file: 'board.js',
                base: read.hash,
                edits: [{ first: 1, last: 1, lines: ['export const status = 1;'] }],
              })
            ).value.saved,
          );
        } else if (mode === 'approve' || mode === 'deny') {
          assert(o.readOnly && o.allowEditProposals);
          assert.equal((await invoke('run_command', { argv: ['pwd'] })).status, 409);
          const read = (await invoke('read_file', { file: 'board.js' })).value;
          const proposed = (
            await invoke('edit_lines', {
              file: 'board.js',
              base: read.hash,
              edits: [{ first: 1, last: 1, lines: ['export const status = 2;'] }],
            })
          ).value;
          assert.equal(proposed.status, 'explanation_required');
          assert.equal(await fs.readFile(file, 'utf8'), 'export const status = 1;\n');
          const confirmation = invoke('explain_action', {
            proposal: proposed.proposal,
            what: 'Update the timetable display status.',
            why: 'Apply the requested display change.',
            effect: 'The board.js file will change in the working folder.',
          });
          const live = desk.active;
          while (
            !desk
              .state(project, 'codex')
              .turns.at(-1)
              .blocks.some((b) => b.id === proposed.proposal && b.phase === 'waiting')
          )
            await new Promise((r) => setTimeout(r, 5));
          desk.decide(project, live.row.id, proposed.proposal, mode === 'approve');
          const saved = (await confirmation).value;
          decision = saved.status ?? saved.saved;
          assert.equal(
            (
              await invoke('explain_action', {
                proposal: proposed.proposal,
                what: 'Try the edit again.',
                why: 'Repeat a past action.',
                effect: 'The source would change.',
              })
            ).status,
            409,
          );
        } else {
          assert(o.readOnly && !o.allowEditProposals);
          assert.equal(
            (await invoke('write_file', { file: 'new.txt', expectedHash: 'new', text: 'sample' }))
              .status,
            409,
          );
        }
        o.text('Completed the requested inspection.');
      },
    });
    const send = async (task, operation, provider = 'codex', setting = 'default') => {
      mode = operation;
      const packet = await briefs.prepare({ task });
      await desk.start({
        p: project,
        provider,
        exe: 'local-fixture',
        settings: { mode: setting },
        requestId: randomUUID(),
        prepared: { task, packet },
        versionStore: () => versions,
      });
      await desk.active?.done;
      const turn = desk.state(project, provider).turns.at(-1);
      assert.equal(turn.phase, 'complete', turn.notice);
      return turn;
    };
    await send(follow, 'no-history');
    await send('Update board.js to display status one.', 'seed');
    await send(follow, 'wrong-provider', 'claude');
    const denied = await send(follow, 'deny');
    assert.equal(decision, 'declined');
    assert.equal(denied.version.count, 0);
    assert.equal(await fs.readFile(file, 'utf8'), 'export const status = 1;\n');
    await fs.writeFile(file, 'export const status = 0;\n');
    await send('Update board.js to display status one.', 'seed');
    const approved = await send(follow, 'approve');
    assert(approved.managedEditRecorded);
    assert.equal(approved.version.count, 1);
    assert.equal(await fs.readFile(file, 'utf8'), 'export const status = 2;\n');
    await send(follow, 'plan', 'codex', 'plan');
    await fs.writeFile(file, 'export const status = 0;\n');
    await send('Update board.js to display status one.', 'seed');
    const declarative =
      'An unscheduled arrival now counts as provisional. Keep the existing timetable format.';
    assert.equal(requestAccess(declarative).readOnly, true);
    const changed = await send(declarative, 'approve');
    assert.equal(changed.version.count, 1);
    assert.equal(await fs.readFile(file, 'utf8'), 'export const status = 2;\n');
    assert.equal(trace.filter((x) => x.offer).length, 3);
  } finally {
    await versions?.close();
    history?.close();
    await briefs?.close();
    await snap?.close();
    await fs.rm(temp, { recursive: true, force: true, maxRetries: 4 });
  }
});
test('explicit restrictions, quoted instructions, ordinary questions and new topics do not offer edit elevation', () => {
  assert.equal(requestAccess(follow).readOnly, true);
  assert(canOfferFollowupEdit(follow));
  for (const q of [
    'Report the total in your reply.',
    'Just report the current dashboard and keep the records in order.',
    'Without edits, ' + follow,
    'Leave the source untouched. ' + follow,
    'Plan only. ' + follow,
    'What happens when a user clicks export?',
    'Explain how to keep the records current.',
    'For example: ' + follow,
    'New topic. ' + follow,
    'What does “' + follow + '” mean?',
    'Audit records must include the clock offset.',
    'Maybe the queue now flushes on every read. Keep the existing API.',
    'The queue must retain signed receipts. Keep all source files unchanged.',
    'Work in read-only mode. The queue now stores receipts. Preserve the existing format.',
    'Pause for now. The queue now stores receipts. Preserve the existing format.',
    'Keep the existing report. Tell me whether the queue now stores receipts.',
  ])
    assert.equal(canOfferFollowupEdit(q), false, q);
});
test('the mutation boundary itself rejects an unconfirmed operation even when a proposal is eligible', async () => {
  const workspace = new ChatWorkspace({
    project: { snapshot: { origin: os.tmpdir() } },
    readOnly: true,
    allowEditProposals: true,
  });
  try {
    await assert.rejects(
      workspace.perform({ kind: 'edit', file: 'declaration.js' }),
      /confirmed one-use proposal/,
    );
  } finally {
    await workspace.close();
  }
});
