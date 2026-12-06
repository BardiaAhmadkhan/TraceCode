import assert from 'node:assert/strict';
import path from 'node:path';
import { readFile } from 'node:fs/promises';
import { accessibility } from './workbench-design.js';
import { chooseAssistant, deskClick, closeDetails } from './conversation-steps.js';
export async function repeatVersionJourney(page, state, shots, releaseRepeat) {
  const root = path.join(state, 'Examples', 'orbit'),
    first = 'Change the selected label to Launch orbit.',
    second = 'I want you to do the same thing here';
  const click = (name) => deskClick(page, name);
  const reviews = page.locator('.chat-review-link');
  const heading = page.locator('.version-request h3');
  const frame = page.frameLocator('#application-frame');
  async function pick(target) {
    await click('Choose items');
    await page.locator('.pick-tray[data-ready=true]').waitFor();
    await target.click();
    await click('Use 1 item');
    await page.locator('#task').waitFor();
  }
  async function reviewLink(index, task, base, outcome) {
    await reviews.nth(index).click();
    await page.waitForFunction(
      ([text, l, r]) =>
        document.querySelector('.version-request h3')?.textContent === text &&
        document.querySelector('[aria-label="Left version"]')?.value === l &&
        document.querySelector('[aria-label="Right version"]')?.value === r,
      [task, base, outcome],
    );
    const role = index === 0 ? 'button' : 'heading';
    const leftName = index === 0 ? 'Advance orbit' : 'Orbital survey';
    await page
      .frameLocator('iframe[title="Version ' + base + ' running project"]')
      .getByRole(role, { name: leftName, exact: true })
      .waitFor();
    await page
      .frameLocator('iframe[title="Version ' + outcome + ' running project"]')
      .getByRole(role, { name: 'Launch orbit', exact: true })
      .waitFor();
    if (await page.getByRole('dialog', { name: 'Expanded version comparison' }).isVisible())
      await page.keyboard.press('Escape');
    await click('Stop comparison');
    await page.locator('[data-tab=coding]').click();
  }
  await page.getByRole('button', { name: /Orbital survey/ }).click();
  await pick(frame.getByRole('button', { name: 'Advance orbit' }));
  await chooseAssistant(page, 'claude');
  await page.locator('#chat-provider .character-mica').waitFor();
  await chooseAssistant(page, 'codex');
  await page.locator('#chat-provider .character-pip').waitFor();
  await page.locator('#task').fill(first);
  await click('Send');
  await reviews.first().waitFor({ timeout: 90000 });
  await page.locator('.chat-clear').click();
  await page.locator('[data-tab=work]').click();
  await pick(frame.getByRole('heading', { name: 'Orbital survey' }));
  await page.locator('#task').fill(second);
  await click('Send');
  await page.locator('.chat-turn').nth(1).waitFor();
  await page.locator('[data-tab=changes]').click();
  await page.locator('.version-entry').filter({ hasText: first }).click();
  await page.getByRole('heading', { name: first, exact: true }).waitFor();
  releaseRepeat();
  await page.waitForFunction(
    () => document.querySelector('[aria-label="Right version"]')?.options.length === 3,
  );
  assert.equal(await heading.innerText(), first);
  assert.equal(await page.getByLabel('Right version', { exact: true }).inputValue(), '2');
  await page.locator('.version-entry').filter({ hasText: second }).click();
  assert.equal(await page.getByLabel('Left version', { exact: true }).inputValue(), '2');
  assert.equal(await page.getByLabel('Right version', { exact: true }).inputValue(), '3');
  const html = await readFile(path.join(root, 'index.html'), 'utf8');
  assert.match(html, /<h1>Launch orbit<\/h1>/);
  assert.match(html, />Launch orbit<\/button/);
  await page.locator('[data-tab=coding]').click();
  await reviews.nth(1).waitFor();
  assert.equal(await page.getByRole('img', { name: 'Codex', exact: true }).count(), 2);
  await page.locator('#task').fill('Explain how the buttons work.');
  await click('Send');
  await page.getByText('The button advances the survey.', { exact: true }).waitFor({ timeout: 90000 });
  await page.waitForFunction(() => !document.querySelector('#start-task').hidden);
  assert.equal(await reviews.count(), 2);
  await accessibility(page, 'Conversation after two edits');
  if (shots) await page.screenshot({ path: path.join(shots, 'repeat-conversation.png') });
  await click('Change folder');
  await click('Close project');
  await click('Enter a path');
  await page.getByLabel('Project folder', { exact: true }).fill(root);
  await click('Open folder');
  await page.locator('[data-tab=coding]').click();
  await reviews.nth(1).waitFor();
  await reviewLink(0, first, '1', '2');
  await reviewLink(1, second, '2', '3');
  await page.locator('[data-tab=changes]').click();
  await page.waitForFunction(
    () => document.querySelector('[aria-label="Right version"]')?.options.length === 3,
  );
  if (shots) await page.screenshot({ path: path.join(shots, 'repeat-history.png') });
}
export async function versionJourney(page, state, shots) {
  const root = path.join(state, 'Examples', 'orbit');
  const click = (name) => deskClick(page, name);
  async function bringIntoView(locator) {
    await locator.evaluate(async (el) => {
      el.scrollIntoView({ block: 'center', behavior: 'instant' });
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    });
  }
  const pose = async (name) => {
    if (shots) {
      await page.evaluate(() => window.scrollTo(0, 0));
      await page.screenshot({ path: path.join(shots, name + '.png'), scale: 'css' });
    }
  };
  // Let WebView2 hit-test the actual native surface, including controls reached by scrolling.
  const emulation = await page.context().newCDPSession(page);
  await emulation.send('Emulation.clearDeviceMetricsOverride');
  await emulation.detach();
  await page.getByRole('button', { name: /Orbital survey/ }).click();
  await page
    .frameLocator('#application-frame')
    .getByRole('button', { name: 'Advance orbit' })
    .waitFor();
  await click('Coding desk');
  await page.locator('#task').fill('Change the Advance orbit button label to Launch orbit.');
  await chooseAssistant(page, 'codex');
  await click('Send');
  await page
    .locator('.chat-prose')
    .getByText('Changed the button to Launch orbit.', { exact: true })
    .waitFor({ timeout: 90000 });
  await pose('result');
  await click('Review changes');
  const one = page.frameLocator('iframe[title="Version 1 running project"]'),
    two = page.frameLocator('iframe[title="Version 2 running project"]');
  await page.locator('[data-side="right"]').getByText('Active version', { exact: true }).waitFor();
  assert.equal(await page.locator('.restore-side').count(), 1);
  if (shots) await page.screenshot({ path: path.join(shots, 'active-comparison.png') });
  await one.getByRole('button', { name: 'Advance orbit' }).click();
  await two.getByRole('button', { name: 'Launch orbit' }).click();
  assert.match(await one.locator('#reading').innerText(), /30°/);
  assert.match(await two.locator('#reading').innerText(), /30°/);
  assert.equal(await page.locator('.version-artifacts').evaluate((d) => d.open), false);
  await page.getByRole('dialog', { name: 'Expanded version comparison' }).waitFor();
  for (const box of await page.locator('.fitted-viewport').all())
    assert.ok(
      await box.evaluate((e) => e.scrollWidth <= e.clientWidth + 1),
      'The complete page width fits the pane',
    );
  await page.getByLabel('Comparison layout').selectOption('left');
  assert.ok(await page.locator('[data-side="right"]').isHidden());
  await page.getByLabel('Comparison layout').selectOption('both');
  await page.getByLabel('Preview scale').selectOption('page');
  assert.match(await one.locator('#reading').innerText(), /30°/);
  await page.getByLabel('Preview scale').selectOption('width');
  if (shots) await page.screenshot({ path: path.join(shots, 'fitted-comparison.png') });
  assert.equal(
    await one.locator('body').evaluate(() => innerWidth),
    await two.locator('body').evaluate(() => innerWidth),
  );
  assert.ok(
    (await one.locator('body').evaluate(() => innerWidth)) >
      0.42 * (await page.evaluate(() => innerWidth)),
  );
  await click('Return to history');
  assert.match(await one.locator('#reading').innerText(), /30°/);
  await accessibility(page, 'Saved versions in the desktop');
  await pose('compare');
  await bringIntoView(page.locator('.version-artifacts summary'));
  await page.locator('.version-artifacts summary').click();
  await page.locator('.version-artifacts .version-file').filter({ hasText: '.qa/result.svg' }).click();
  await page.waitForFunction(
    () => document.querySelector('.version-file-content img')?.naturalWidth === 540,
  );
  await page.getByText('Inspect current working files', { exact: true }).click();
  await page.locator('.changed-files button').filter({ hasText: '.qa/result.svg' }).click();
  await page.waitForFunction(() => document.querySelector('.review-detail img')?.naturalWidth === 540);
  await page.getByText('Inspect current working files', { exact: true }).click();
  await bringIntoView(page.getByRole('button', { name: 'Mark reviewed', exact: true }));
  await click('Mark reviewed');
  await page.getByRole('button', { name: 'Reviewed', exact: true }).waitFor();
  await click('Ask for an adjustment');
  await page.locator('#adjustment-row').waitFor();
  assert.match(await page.locator('#adjustment-title').innerText(), /version 2/);
  await page.locator('#task').fill('Use the label Start orbit instead.');
  await click('Preview request');
  await page.waitForFunction(
    () =>
      !document.querySelector('#request-preview').hidden &&
      document.querySelector('#request-text').textContent.includes('Follow-up to version 2'),
  );
  await click('Close preview');
  await closeDetails(page);
  await click('Send');
  await page
    .locator('.chat-prose')
    .getByText('Changed the button to Start orbit.', { exact: true })
    .waitFor({ timeout: 90000 });
  await page.locator('.chat-turn').last().getByRole('button', { name: 'Review changes' }).click();
  await page
    .frameLocator('iframe[title="Version 3 running project"]')
    .getByRole('button', { name: 'Start orbit' })
    .waitFor();
  await page.getByLabel('Left version').selectOption('1');
  await click('Run side by side');
  await one.getByRole('button', { name: 'Advance orbit' }).waitFor();
  await page
    .frameLocator('iframe[title="Version 3 running project"]')
    .getByRole('button', { name: 'Start orbit' })
    .waitFor();
  await click('Stop comparison');
  await click('Coding desk');
  assert.ok(await page.locator('#terminal-host').isHidden());
  await accessibility(page, 'Completed conversation');
  await pose('assistant-conversation-result');
  await click('Change folder');
  await click('Close project');
  await page.locator('#close-project').waitFor({ state: 'hidden' });
  await click('Enter a path');
  await page.getByLabel('Project folder', { exact: true }).fill(root);
  await click('Open folder');
  await click('Coding desk');
  await page.locator('.chat-turn').last().getByRole('button', { name: 'Review changes' }).waitFor();
  await click('Changes');
  await page.getByRole('button', { name: /Use the label Start orbit instead/ }).waitFor();
  assert.equal(await page.getByLabel('Left version').locator('option').count(), 3);
  await pose('requests');
  await page.getByLabel('Left version').selectOption('1');
  await page.getByLabel('Right version').selectOption('3');
  await click('Run side by side');
  await page.getByRole('button', { name: 'Restore version 1', exact: true }).click();
  const confirm = page.getByRole('dialog', { name: 'Restore version 1', exact: true });
  await confirm.getByText(/Your current working files are saved/).waitFor();
  await confirm.getByRole('button', { name: 'Cancel', exact: true }).click();
  await page
    .frameLocator('iframe[title="Version 3 running project"]')
    .getByRole('button', { name: 'Start orbit' })
    .waitFor();
  await page.getByRole('button', { name: 'Restore version 1', exact: true }).click();
  await confirm.getByRole('button', { name: 'Restore working folder' }).click();
  await page
    .frameLocator('#application-frame')
    .getByRole('button', { name: 'Advance orbit' })
    .waitFor();
  assert.match(await page.locator('#feedback').innerText(), /restored to version 1/i);
  await click('Changes');
  await page
    .getByRole('button', { name: /Restored version 1/ })
    .first()
    .waitFor();
  assert.ok((await page.getByLabel('Left version').locator('option').count()) > 3);
  await page.getByLabel('Left version', { exact: true }).selectOption('1');
  await page.getByLabel('Right version', { exact: true }).selectOption('3');
  await click('Run side by side');
  await page.locator('[data-side="left"]').getByText('Active version', { exact: true }).waitFor();
  await page.getByRole('button', { name: 'Restore version 3', exact: true }).waitFor();
  assert.equal(await page.locator('.restore-side').count(), 1);
  await click('Stop comparison');
  const rightList = page.getByLabel('Right version', { exact: true });
  const restored = await rightList.locator('option').first().getAttribute('value');
  await rightList.selectOption(restored);
  await click('Run side by side');
  await page.getByText('Same working files', { exact: true }).waitFor();
  assert.equal(await page.locator('.restore-side').count(), 0);
  assert.equal(await page.getByText('Active version', { exact: true }).count(), 1);
  await click('Stop comparison');
  console.log(
    'Desktop verified two request versions, completion review, adjustment, live side-by-side interaction and reopen.',
  );
}
