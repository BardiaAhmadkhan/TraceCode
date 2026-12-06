import { seedActionProject, finalLimits, finalLabels } from './chat-endpoint.js';
import { openDetails } from './conversation-steps.js';
import assert from 'node:assert/strict';
import { mkdir, writeFile, copyFile, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { accessibility } from './workbench-design.js';
export async function chatJourney(page, state, shots, provider) {
  const root = path.join(state, 'Orbital survey');
  await mkdir(root);
  await seedActionProject(root);
  await writeFile(path.join(root, 'index.html'), '<button>Open the orbit</button>');
  await copyFile(
    fileURLToPath(new URL('../web/studio/orbital-survey.png', import.meta.url)),
    path.join(root, 'orbit.png'),
  );
  await copyFile(
    fileURLToPath(new URL('./fixtures/selection-motion.webm', import.meta.url)),
    path.join(root, 'motion.webm'),
  );
  const wave = Buffer.alloc(44 + 32000);
  wave.write('RIFF');
  wave.writeUInt32LE(wave.length - 8, 4);
  wave.write('WAVEfmt ', 8);
  wave.writeUInt32LE(16, 16);
  wave.writeUInt16LE(1, 20);
  wave.writeUInt16LE(1, 22);
  wave.writeUInt32LE(8000, 24);
  wave.writeUInt32LE(16000, 28);
  wave.writeUInt16LE(2, 32);
  wave.writeUInt16LE(16, 34);
  wave.write('data', 36);
  wave.writeUInt32LE(wave.length - 44, 40);
  for (let i = 0; i < (wave.length - 44) / 2; i++)
    wave.writeInt16LE(Math.round(2800 * Math.sin((i * 2 * Math.PI * 320) / 8000)), 44 + 2 * i);
  await writeFile(path.join(root, 'tone.wav'), wave);
  await writeFile(path.join(root, 'notes.txt'), 'This preview belongs to the conversation.');
  const click = (name) => page.getByRole('button', { name, exact: true }).click();
  await click('Enter a path');
  await page.getByLabel('Project folder', { exact: true }).fill(root);
  await click('Open folder');
  await page.locator('[data-tab="coding"]').click();
  await page.locator('#chat-home').waitFor();
  await page.waitForFunction(() =>
    document.querySelector('#client-state')?.textContent?.includes(' · '),
  );
  await page.locator('#chat-provider').click();
  await page.locator('#client').selectOption(provider);
  await page.locator('#chat-close-options').click();
  await page.waitForFunction(
    (id) =>
      document.querySelector('#chat-provider-name').textContent ===
      (id === 'claude' ? 'Claude Code' : 'Codex'),
    provider,
  );
  await page
    .getByRole('textbox', { name: 'Message', exact: true })
    .fill(
      'Add the orbit welcome message and issue a secure recovery token, then send the orbit preview.',
    );
  await page.locator('#start-task:enabled').waitFor({ timeout: 45000 });
  if (shots) await page.screenshot({ path: path.join(shots, provider + '-composer.png') });
  await page.locator('#task').press('Enter');
  await page.waitForFunction(
    (id) =>
      document.querySelector('.chat-assistant .chat-byline strong')?.textContent ===
      (id === 'claude' ? 'Claude Code' : 'Codex'),
    provider,
  );
  const decision = page.locator('.chat-decision').filter({ hasText: 'Your permission is needed' });
  await Promise.race([
    decision.waitFor({ timeout: 90000 }),
    page
      .locator('.chat-assistant .chat-prose')
      .first()
      .waitFor({ timeout: 90000 })
      .then(() => {
        throw Error('The local assistant finished before requesting the expected permission.');
      }),
  ]);
  assert.match(await decision.innerText(), /preview will use your selected project/);
  const reasoning = decision.locator('.chat-verified');
  await reasoning.locator('summary').click();
  assert.match(
    await reasoning.innerText(),
    /checks\/package\.json \(preview\).*checks\/tools\/report\.sh · 2/s,
  );
  if (shots) await page.screenshot({ path: path.join(shots, provider + '-source-review.png') });
  await reasoning.locator('summary').click();
  assert.equal(await page.locator('#terminal-host').isVisible(), false);
  assert.doesNotMatch(
    await page.locator('#chat-log').innerText(),
    /explanation_required|mcp__|write_file|tool_use|exec_command/,
  );
  if (provider === 'codex') {
    await page.locator('[data-tab=work]').click();
    await page.locator('[data-tab=coding]').click();
    await decision.waitFor();
  }
  if (shots) await page.screenshot({ path: path.join(shots, provider + '-permission.png') });
  await decision
    .getByRole('button', { name: provider === 'claude' ? 'Allow once' : 'Decline', exact: true })
    .click();
  await page.locator('.chat-attachment img').waitFor({ timeout: 100000 });
  await page.waitForFunction(() => document.querySelector('.chat-attachment img')?.naturalWidth > 0);
  await page.getByText('The observatory welcome is ready.', { exact: false }).first().waitFor();
  await page.getByRole('button', { name: 'Review changes', exact: true }).waitFor();
  assert.equal(
    await page.locator('.chat-decision').filter({ hasText: 'Read project information' }).count(),
    0,
    'The routine text inspection should have no permission card',
  );
  assert.ok(!(await page.locator('#chat-log').innerText()).includes('cedar-native-fixture'));
  assert.equal(await readFile(path.join(root, 'welcome.txt'), 'utf8'), 'Welcome to the orbit.');
  assert.equal(await readFile(path.join(root, 'limits.ts'), 'utf8'), finalLimits);
  assert.equal(
    await readFile(path.join(root, 'access.ts'), 'utf8'),
    'export const recoveryToken = crypto.randomUUID();',
  );
  assert.equal(await readFile(path.join(root, 'labels.ts'), 'utf8'), finalLabels);
  const citation = page.getByRole('button', { name: 'labels.ts:2', exact: true });
  await citation.click();
  const excerpt = page.locator('#chat-source-dialog[open]');
  await excerpt.waitFor();
  const phrase = excerpt.locator('mark').first();
  assert.equal(await phrase.innerText(), 'Orbit ready');
  assert.ok(
    await phrase.evaluate((e) => {
      const r = e.getBoundingClientRect(),
        p = e.closest('.chat-source-lines').getBoundingClientRect();
      return r.left >= p.left && r.right <= p.right + 1 && r.top >= p.top && r.bottom <= p.bottom + 1;
    }),
  );
  assert.match(await excerpt.innerText(), /Orbit ready/);
  assert.doesNotMatch(await excerpt.innerText(), /Orbit launched/);
  if (shots) await excerpt.screenshot({ path: path.join(shots, provider + '-source-excerpt.png') });
  await accessibility(page, 'Historical source excerpt');
  await page.keyboard.press('Escape');
  await excerpt.waitFor({ state: 'hidden' });
  await page.waitForFunction(() => document.activeElement?.classList.contains('chat-citation'));
  assert.ok(await citation.evaluate((b) => b === document.activeElement));
  await assert.rejects(readFile(path.join(root, 'checks', 'preview.txt')), { code: 'ENOENT' });
  await page.waitForFunction(
    () =>
      [...document.querySelectorAll('.chat-attachment video,.chat-attachment audio')].length === 2 &&
      [...document.querySelectorAll('.chat-attachment video,.chat-attachment audio')].every(
        (m) => m.readyState >= 1 && m.duration > 0,
      ),
    null,
    { timeout: 30000 },
  );
  await page.locator('.chat-attachment :is(video,audio)').evaluateAll(async (nodes) => {
    await Promise.all(
      nodes.map(async (n) => {
        n.muted = true;
        await n.play();
      }),
    );
  });
  await page.waitForFunction(() =>
    [...document.querySelectorAll('.chat-attachment :is(video,audio)')].every(
      (n) => n.currentTime > 0.1,
    ),
  );
  await page.locator('.chat-attachment :is(video,audio)').evaluateAll((nodes) =>
    nodes.forEach((n) => {
      n.pause();
      n.currentTime = 0;
    }),
  );
  const composer = await page.locator('#task-form').boundingBox();
  assert.ok(
    composer.y + composer.height <= (await page.evaluate(() => innerHeight)),
    'The composer fits below messages and project notices',
  );
  const download = page.getByRole('link', { name: 'Save file', exact: true });
  const saved = await download.evaluate(async (a) => {
    const res = await fetch(a.href, { headers: { Range: 'bytes=0-3' } });
    return [res.status, res.headers.get('content-disposition'), await res.text()];
  });
  assert.equal(saved[0], 206);
  assert.match(saved[1], /attachment/);
  assert.equal(saved[2], 'This');
  const destination = path.join(state, 'downloads');
  await mkdir(destination);
  const protocol = await page.context().newCDPSession(page);
  try {
    await protocol.send('Browser.setDownloadBehavior', {
      behavior: 'allow',
      downloadPath: destination,
    });
    await download.click();
    const limit = Date.now() + 10000;
    let contents;
    while (Date.now() < limit && !contents) {
      contents = await readFile(path.join(destination, 'notes.txt'), 'utf8').catch(() => null);
      if (!contents) await new Promise((r) => setTimeout(r, 100));
    }
    assert.equal(contents, 'This preview belongs to the conversation.');
  } finally {
    await protocol.send('Browser.setDownloadBehavior', { behavior: 'default' });
    await protocol.detach();
  }
  await page.locator('.chat-image-button').click();
  await page.locator('#chat-media-dialog[open] img').waitFor();
  await page.locator('#chat-close-media').click();
  if (shots) {
    await page.locator('#chat-scroll').evaluate((e) => {
      e.scrollTop = e.scrollHeight;
    });
    await page.screenshot({ path: path.join(shots, provider + '-conversation.png') });
  }
  await accessibility(page, 'Unified assistant conversation');
  await click('Review changes');
  await page.getByRole('heading', { name: 'Version history', exact: true }).waitFor();
  await page
    .locator('.version-file')
    .filter({ hasText: 'limits.ts' })
    .getByText(/Includes other edits/)
    .waitFor();
  await page
    .locator('.version-file')
    .filter({ hasText: 'welcome.txt' })
    .getByText(/Matches request edits/)
    .waitFor();
  const back = page.getByRole('button', { name: 'Return to history', exact: true });
  if (await back.isVisible()) await back.click();
  await page.locator('.version-file').filter({ hasText: 'limits.ts' }).click();
  await page
    .locator('.version-file-content')
    .getByText(/cover only part/)
    .waitFor();
  if (shots)
    await page
      .locator('.version-diff')
      .screenshot({ path: path.join(shots, provider + '-edit-review.png') });
  await page.locator('[data-tab="coding"]').click();
  await page.locator('.chat-attachment img').waitFor();
  console.log(
    provider +
      ' native chat: sent from the composer, reviewed the model explanation, recorded the one-time decision, opened shared media and reviewed the version.',
  );
}
