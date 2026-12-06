import assert from 'node:assert/strict';
import path from 'node:path';
import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { tid, sid, field, pack, span } from './fixtures.js';
import {
  openProjectView,
  deskClick,
  chooseAssistant,
  openDetails,
  closeDetails,
} from './conversation-steps.js';
import { accessibility } from './workbench-design.js';

// The fixture exports explicit OTLP responses against the real saved bytes. The
// desktop then has two independently addressable observations in its archive.
async function exportOutcome(page, state, code) {
  await page.locator('#run-state').click();
  const dialog = page.getByRole('dialog', { name: 'Run details' });
  const origin = new URL(
    await dialog.getByRole('link', { name: /Open trace archive/ }).getAttribute('href'),
  ).origin;
  await dialog.getByRole('button', { name: 'Close details' }).click();
  const src = async (file, part) => {
    const body = await readFile(path.join(state, 'Examples', 'orbit', file), 'utf8');
    const lines = body.split(/\r?\n/),
      index = lines.findIndex((l) => l.includes(part));
    assert.ok(index >= 0);
    return [
      field('code.file.path', file),
      field('code.line.number', index + 1),
      field('code.column.number', lines[index].indexOf(part) + 1),
      field('tracecode.source.sha256', createHash('sha256').update(body).digest('hex')),
    ];
  };
  const traceId = tid(code),
    tag = code === 200 ? 'Advance orbit' : 'Launch orbit';
  const records = [
    span(1, {
      traceId,
      name: 'Click',
      attributes: [
        field('tracecode.layer', 'ui'),
        field('tracecode.ui.action', 'Check bearing'),
        ...(await src('game.js', 'advanceOrbit')),
      ],
    }),
    span(2, {
      traceId,
      parentSpanId: sid(1),
      name: 'Check label',
      attributes: [
        field('tracecode.layer', 'http'),
        field('http.response.status_code', code),
        ...(await src('index.html', tag)),
      ],
    }),
  ];
  const r = await page.request.post(origin + '/v1/traces', { data: pack(records) });
  assert.ok(r.ok(), await r.text());
}

export async function reasoningJourney(page, shots, state) {
  const paired = process.env.TRACECODE_REASONING_JOURNEY === 'outcomes';

  const click = (name) => deskClick(page, name),
    followup = 'What should I check after that change?';
  const task = 'Change the Advance orbit button label to Launch orbit.';
  const device = await page.context().newCDPSession(page);
  await device.send('Emulation.clearDeviceMetricsOverride');
  await device.detach();
  await page.getByRole('button', { name: /Orbital survey/ }).click();
  const advance = page
    .frameLocator('#application-frame')
    .getByRole('button', { name: 'Advance orbit' });
  await advance.waitFor();
  await click('Record workflow');
  await page.getByText('Use the project as you normally would.', { exact: true }).waitFor();
  await advance.click();
  await page.getByText('1 step recorded', { exact: true }).waitFor();
  await click('Finish recording');
  await page.getByText('Recorded workflow', { exact: true }).waitFor();
  if (paired) await exportOutcome(page, state, 200);
  await click('Coding desk');
  await chooseAssistant(page, 'codex');
  await page.locator('#task').fill(task);
  await click('Send');
  await page
    .locator('.chat-prose')
    .getByText('Changed the button to Launch orbit.', { exact: true })
    .waitFor({ timeout: 90000 });
  await openProjectView(page, 'work');
  await page
    .frameLocator('#application-frame')
    .getByRole('button', { name: 'Launch orbit' })
    .waitFor({ timeout: 40000 });
  if (paired) await exportOutcome(page, state, 503);
  await click('Coding desk');
  await click('Review changes');
  await page.getByRole('dialog', { name: 'Expanded version comparison' }).waitFor();
  const guidance = page.locator('.comparison-guidance > summary');
  await guidance.click();
  const checks = page.getByRole('region', { name: 'Recorded checks' });
  await checks.waitFor();
  await checks
    .locator('summary')
    .filter({ hasText: paired ? 'Check bearing' : 'Advance orbit' })
    .first()
    .click();
  await checks.getByRole('link', { name: 'Open recorded action' }).waitFor();
  const proof = await checks.innerText();
  if (paired) {
    const outcomes = checks.getByRole('region', { name: 'Observed outcomes' });
    await outcomes.waitFor();
    for (const [word, code] of [
      ['Earlier code', 200],
      ['Resulting code', 503],
    ]) {
      const link = outcomes.getByRole('link', { name: new RegExp(word + ' · HTTP ' + code) });
      const href = new URL(await link.getAttribute('href')),
        ids = new URLSearchParams(href.hash.slice(1));
      assert.equal(ids.get('trace'), tid(code));
      assert.equal(ids.get('span'), sid(2));
      const source = await page.request.get(href.origin + '/api/query/get_source', {
        params: { traceId: ids.get('trace'), spanId: ids.get('span') },
      });
      assert.ok(source.ok());
      assert.match(await source.text(), /index\.html/);
    }
    if (shots) await outcomes.screenshot({ path: path.join(shots, 'recorded-outcomes.png') });
  } else assert.match(proof, /Saved workflow · step 1/);
  assert.match(proof, /index\.html:\d+/);
  assert.match(proof, paired ? /Resulting source/ : /Earlier source/);
  const link = checks.getByRole('link', { name: 'Open recorded action' });
  const target = new URL(await link.getAttribute('href')),
    anchor = new URLSearchParams(target.hash.slice(1));
  assert.ok(anchor.get('trace') && anchor.get('span'));
  const response = await page.request.get(target.origin + '/api/query/get_source', {
    params: { traceId: anchor.get('trace'), spanId: anchor.get('span') },
  });
  assert.ok(response.ok());
  assert.ok((await response.text()).includes(paired ? 'game.js' : 'index.html'));
  if (shots) await checks.screenshot({ path: path.join(shots, 'connected-version-check.png') });
  await click('Return to history');
  await accessibility(page, 'Connected version review');
  for (const provider of ['codex', 'claude']) {
    if (provider === 'claude') {
      await openProjectView(page, 'changes');
      await page
        .locator('.version-entry')
        .filter({ hasText: task.slice(0, 28) })
        .click();
    }
    await click('Ask for an adjustment');
    await page.locator('#adjustment-row').waitFor();
    await chooseAssistant(page, provider);
    await page.locator('#task').fill(followup);
    await openDetails(page);
    await page.getByRole('region', { name: 'Connected evidence' }).waitFor();
    await click('Preview request');
    await page.locator('#request-preview').waitFor();
    const preview = await page.locator('#request-text').innerText();
    assert.match(preview, /Recorded connections/);
    assert.match(preview, paired ? /Try .*Check bearing/ : /Try .*Advance orbit/);
    if (paired)
      assert.match(
        preview,
        /Observed Check label for Check bearing .*earlier HTTP 200 .*resulting HTTP 503/,
      );
    assert.match(preview, /Launch orbit/);
    await click('Close preview');
    await openDetails(page);
    await page.getByRole('region', { name: 'Connected evidence' }).waitFor();
    await closeDetails(page);
    await click('Send');
    const reply = page
      .locator('.chat-assistant .chat-prose')
      .filter({ hasText: paired ? 'Compare the recorded responses' : 'Replay Advance orbit' })
      .last();
    await reply.waitFor({ timeout: 90000 });
    await reply.getByRole('button', { name: /index\.html:\d+/ }).click();
    const dialog = page.locator('#chat-source-dialog');
    const live = page.getByRole('region', { name: 'Source excerpt' }).locator('.at');
    await dialog.or(live).filter({ visible: true }).first().waitFor();
    if (await dialog.isVisible()) {
      assert.match(await dialog.innerText(), /Launch orbit/);
      await dialog.getByRole('button', { name: 'Close', exact: true }).click();
    } else {
      assert.match(await live.innerText(), /Launch orbit/);
      await click('Coding desk');
    }
  }
  console.log(
    'Native version history, saved workflow, recorded source, reply citations and both assistant transports passed.',
  );
}
