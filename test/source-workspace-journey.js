import assert from 'node:assert/strict';
import path from 'node:path';
import { mkdir, writeFile, copyFile } from 'node:fs/promises';
import { openProjectView, chooseAssistant, closeDetails, deskClick } from './conversation-steps.js';
import { accessibility } from './workbench-design.js';

export async function sourceWorkspaceJourney(page, state, shots, baseline = false) {
  const click = (n) => deskClick(page, n),
    root = path.join(state, 'Harbour reservations');
  await mkdir(path.join(root, 'app', 'pricing'), { recursive: true });
  await mkdir(path.join(root, 'media'));
  const html = [
    '<!doctype html>',
    '<html lang="en-CA">',
    '  <head>',
    '    <meta charset="utf-8">',
    '    <title>Harbour reservations</title>',
    '    <meta name="description" content="Sailing times and harbour reservations">',
    '  </head>',
    '  <body>',
    '    <main id="reservations">',
    '      <h1>Harbour reservations</h1>',
    '      <button id="arrival">Find an arrival</button>',
    '      <button id="reserve">Reserve a berth</button>',
    '      <output id="result">Choose a sailing</output>',
    '      <!-- Published sailing schedule -->',
    ...Array.from({ length: 61 }, (_, i) => '      <p>Sailing ' + (i + 1) + '</p>'),
    '      <h2>Schedule overview</h2>',
    '    </main>',
    '    <script src="app/pricing/booking.js"></script>',
    '  </body>',
    '</html>',
  ].join('\n');
  await writeFile(path.join(root, 'index.html'), html);
  await writeFile(
    path.join(root, 'app', 'pricing', 'booking.js'),
    "const berthCost = 27;\nfunction reserveBerth() {\n  document.querySelector('#result').textContent = 'Berth reserved';\n}\ndocument.querySelector('#reserve').addEventListener('click', reserveBerth);\n",
  );
  await copyFile(
    new URL('./fixtures/selection-motion.webm', import.meta.url),
    path.join(root, 'media', 'arrivals.webm'),
  );
  const png = await page.evaluate(() => {
    const c = document.createElement('canvas');
    c.width = 160;
    c.height = 100;
    const ctx = c.getContext('2d');
    ctx.fillStyle = '#294251';
    ctx.fillRect(0, 0, 160, 100);
    ctx.fillStyle = '#d3be8b';
    ctx.fillRect(20, 36, 120, 16);
    return c.toDataURL('image/png').split(',')[1];
  });
  await writeFile(path.join(root, 'media', 'berth.png'), Buffer.from(png, 'base64'));
  const pose = async (name) => {
    if (shots) await page.screenshot({ path: path.join(shots, name + '.png'), scale: 'css' });
  };
  const device = await page.context().newCDPSession(page);
  await device.send('Emulation.clearDeviceMetricsOverride');
  await device.detach();
  await click('Enter a path');
  await page.getByLabel('Project folder', { exact: true }).fill(root);
  await click('Open folder');
  const preview = page.frameLocator('#application-frame');
  await preview.getByRole('button', { name: 'Reserve a berth' }).waitFor();
  await click('Coding desk');
  await page.locator('.chat-empty h3').waitFor();
  await pose('coding-desk');
  const position = await page
    .locator('.chat-empty h3')
    .evaluate(
      (e) =>
        e.getBoundingClientRect().top -
        document.querySelector('.chat-scroll').getBoundingClientRect().top,
    );
  console.log('Empty heading offset ' + position);
  if (!baseline) {
    await page.locator('#task').fill('Check the harbour project.');
    await openProjectView(page, 'work');
    await click('Choose items');
    await page.locator('.pick-tray[data-ready=true]').waitFor();
    assert.ok(await page.getByRole('button', { name: 'Use 0 items' }).isDisabled());
    const reserve = preview.getByRole('button', { name: 'Reserve a berth' }),
      arrival = preview.getByRole('button', { name: 'Find an arrival' });
    await reserve.click();
    await page.getByRole('button', { name: 'Use 1 item', exact: true }).waitFor();
    await arrival.click();
    await page.getByRole('button', { name: 'Use 2 items', exact: true }).waitFor();
    await arrival.click();
    await click('Use 1 item');
    await closeDetails(page);
    assert.equal(await page.locator('#task').inputValue(), 'Check the harbour project.');
    assert.equal(await preview.locator('#result').textContent(), 'Choose a sailing');
    await page.getByRole('button', { name: 'Remove selection', exact: true }).click();
    await page.locator('#task').fill('');
    assert.equal(await page.locator('#run-menu,.pick-multiple').count(), 0);
    assert.equal(await page.getByRole('link', { name: /Open preview/ }).count(), 0);
    await openProjectView(page, 'work');
    await reserve.click();
    await preview.getByText('Berth reserved', { exact: true }).waitFor();
    await page.getByRole('button', { name: 'Work on this interaction' }).waitFor();
  }
  await click('Source files');
  const doc = page.getByRole('region', { name: 'Selected source file' });
  await doc.getByRole('heading', { name: 'index.html', exact: true }).waitFor();
  await pose('source-reader');
  if (baseline) return;
  const tree = page.getByRole('tree', { name: 'Project files' }),
    node = (name) => tree.getByRole('treeitem', { name, exact: true });
  const sheet = doc.getByRole('region', { name: 'Source excerpt' });
  await sheet.evaluate((e) => (e.scrollTop = e.scrollHeight));
  await sheet.locator('button[data-line="45"]').waitFor();
  assert.ok((await sheet.locator(':scope > div').count()) <= 168);
  assert.ok((await doc.locator('.tok-tag').count()) > 0);
  assert.ok((await doc.locator('.tok-attribute').count()) > 0);
  await doc.getByLabel('Jump to a section').selectOption({ label: 'Schedule overview · L76' });
  await page.waitForFunction(
    () => document.querySelector('.source-number[aria-current]')?.dataset.line === '76',
  );
  await doc.getByRole('button', { name: 'Find in file', exact: true }).click();
  await doc
    .getByRole('searchbox', { name: 'Text to find in this file' })
    .fill('Published sailing schedule');
  await doc.getByRole('button', { name: 'Next match', exact: true }).click();
  await doc.locator('.source-point').getByText('Published sailing schedule').waitFor();
  await doc.getByRole('button', { name: 'Close search' }).click();
  await click('Add file to request');
  await node('Open folder app').click();
  await node('Open folder pricing').click();
  await node('app/pricing/booking.js').click();
  await doc.getByRole('heading', { name: 'booking.js' }).waitFor();
  await click('Add file to request');
  await click('Up one folder');
  await doc.getByRole('heading', { name: 'pricing', exact: true }).waitFor();
  await click('Back');
  await doc.getByRole('heading', { name: 'booking.js' }).waitFor();
  await click('Forward');
  await doc.getByRole('heading', { name: 'pricing', exact: true }).waitFor();
  await click('Back');
  await page.getByLabel('Find a file', { exact: true }).fill('berth.png');
  await node('media/berth.png').click();
  await page.waitForFunction(() => document.querySelector('.media-stage img')?.naturalWidth === 160);
  await click('Add file to request');
  await page.getByLabel('Find a file', { exact: true }).fill('');
  await node('Open folder media').waitFor();
  await node('media/berth.png').focus();
  await page.keyboard.press('ArrowLeft');
  assert.equal(
    await page.evaluate(() => document.activeElement?.getAttribute('aria-label')),
    'Open folder media',
  );
  await accessibility(page, 'Source library and staged files');
  await pose('source-files-attached');
  await node('media/arrivals.webm').click();
  await doc.getByRole('heading', { name: 'arrivals.webm' }).waitFor();
  await click('Add file to request');
  await click('Use 4 files');
  await closeDetails(page);
  for (const provider of ['codex', 'claude']) {
    await chooseAssistant(page, provider);
    await page
      .locator('#task')
      .fill('Which recorded actions use the files I attached for the harbour project?');
    await click('Preview request');
    await page.locator('#request-preview').waitFor();
    const packet = await page.locator('#request-text').innerText();
    assert.match(packet, /Files selected by the user/);
    assert.match(packet, /Recorded file use .*Reserve a berth.*booking\.js:/i);
    assert.match(packet, /complete file, lines 1–80/);
    assert.match(packet, /berthCost = 27/);
    assert.match(packet, /Selected image · media\/berth.png/);
    assert.match(packet, /Selected video · media\/arrivals.webm.*sampled video frames attached/);
    await click('Close preview');
    await closeDetails(page);
    await click('Send');
    await page
      .locator('.chat-assistant .chat-prose')
      .getByText('The attached source and harbour image arrived.', { exact: true })
      .last()
      .waitFor({ timeout: 90000 });
  }
  await page.locator('#task').fill('Keep this draft.');
  await writeFile(path.join(root, 'index.html'), html.replace('Schedule overview', 'Evening schedule'));
  await page.locator('[data-tab=work]').click();
  await preview.getByRole('heading', { name: 'Evening schedule' }).waitFor({ timeout: 40000 });
  await click('Coding desk');
  assert.equal(await page.locator('#task').inputValue(), 'Keep this draft.');
  console.log(
    'Verified automatic preview update, counted selection, source navigation, whole source files, image delivery and draft recovery.',
  );
}
