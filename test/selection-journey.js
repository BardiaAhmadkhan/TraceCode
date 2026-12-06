import {
  openProjectView,
  deskClick,
  openDetails,
  closeDetails,
  chooseAssistant,
} from './conversation-steps.js';
import assert from 'node:assert/strict';
import { mkdir, writeFile, readFile, copyFile } from 'node:fs/promises';
import path from 'node:path';
import { accessibility } from './workbench-design.js';
const html =
  '<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Parcel workspace</title><link rel="stylesheet" href="ui.css"></head><body><main>\n' +
  '<h1>Parcel workspace</h1>\n<section class="card" aria-label="Delivery options"><h2>Delivery options</h2>\n' +
  '<button id="reserve" data-tracecode-feature="parcel.reserve"><span>Reserve parcel</span></button><button id="refund"><span>Refund parcel</span></button></section>\n' +
  '<ol class="steps"><li id="current"><span class="number">1</span><div><strong>Coverage</strong><small>Does the RTA likely apply?</small></div></li>\n' +
  '<li><span class="number">2</span><div><strong>Stage</strong><small>Choose a route</small></div></li></ol>\n' +
  '<div class="tilted" aria-label="Shipping label">Print label</div></main><script>window.activations=0;document.addEventListener("click",()=>window.activations++);</script></body></html>';
const css =
  '*{box-sizing:border-box}body{margin:0;background:#f7f9f9;color:#25354a;font:16px/1.45 Arial,sans-serif}main{width:min(520px,95%);margin:18px auto}h1{font-size:24px}h2{margin:0 0 12px;font-size:19px}.card{padding:18px;background:white;border:1px solid #9aaaba;border-radius:20px 12px 18px 9px}.card button{border:0;border-radius:8px;padding:8px 14px;background:#284c80;color:white;margin-right:8px}.steps{padding:0;list-style:none;position:relative}.steps li{position:relative;display:grid;grid-template-columns:36px 1fr;gap:12px;align-items:start;min-height:70px}.steps .number{display:grid;place-items:center;width:36px;height:36px;border-radius:50%;background:#405ebc;color:white;box-shadow:0 0 0 5px rgba(28,86,201,.13)}.steps strong,.steps small{display:block}.tilted{width:100px;background:#ecd9b5;border-radius:8px;transform:rotate(-7deg);padding:4px}';
export async function selectionJourney(page, state, shots, before = false) {
  const root = path.join(state, 'Parcel workspace');
  await mkdir(path.join(root, '.qa'), { recursive: true });
  const png = await readFile(new URL('../web/studio/orbital-survey.png', import.meta.url));
  await writeFile(path.join(root, 'index.html'), html);
  await writeFile(path.join(root, 'ui.css'), css);
  await writeFile(path.join(root, '.qa', 'card-after-1440.png'), png);
  await writeFile(
    path.join(root, 'icon.svg'),
    '<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32">\n<circle cx="16" cy="16" r="12" fill="navy"/>\n</svg>',
  );
  await copyFile(
    new URL('./fixtures/selection-motion.webm', import.meta.url),
    path.join(root, 'demo.webm'),
  );
  for (const f of ['selection-image.tiff', 'selection-motion.avi'])
    await copyFile(new URL('./fixtures/' + f, import.meta.url), path.join(root, f));
  const click = (name) => deskClick(page, name);
  const capture = async (name, target = page) => {
    if (shots) await target.screenshot({ path: path.join(shots, name + '.png'), scale: 'css' });
  };
  await page.setViewportSize({ width: 1440, height: 900 });
  await click('Enter a path');
  await page.getByLabel('Project folder', { exact: true }).fill(root);
  await click('Open folder');
  const app = page.frameLocator('#application-frame'),
    row = app.locator('#current'),
    card = app.locator('.card'),
    number = row.locator('.number');
  async function captureFrame(name, target) {
    if (!shots) return;
    const r = await target.boundingBox();
    await page.screenshot({
      path: path.join(shots, name + '.png'),
      clip: { x: r.x - 8, y: r.y - 8, width: r.width + 16, height: r.height + 16 },
      scale: 'css',
    });
  }
  await row.waitFor();
  const base = await row.screenshot({ scale: 'css' }),
    cardBase = await card.screenshot({ scale: 'css' });
  await click(before ? 'Choose an item' : 'Choose items');
  await row.hover({ position: { x: 305, y: 58 } });
  await page.waitForTimeout(85);
  await captureFrame('step', row);
  const active = await row.screenshot({ scale: 'css' });
  await card.hover({ position: { x: 9, y: 31 } });
  await page.waitForTimeout(85);
  await captureFrame('card', card);
  if (before) return;
  const cardPick = await card.screenshot({ scale: 'css' });
  async function regions(original, painted, rects) {
    return page.evaluate(
      async ({ original, painted, rects }) => {
        async function pixels(base64) {
          const bytes = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0)),
            bitmap = await createImageBitmap(new Blob([bytes], { type: 'image/png' })),
            c = new OffscreenCanvas(bitmap.width, bitmap.height),
            ctx = c.getContext('2d');
          ctx.drawImage(bitmap, 0, 0);
          return ctx.getImageData(0, 0, c.width, c.height);
        }
        const a = await pixels(original),
          b = await pixels(painted);
        return rects.map(([x, y, w, h]) => {
          let n = 0;
          for (let j = y; j < y + h; j++)
            for (let i = x; i < x + w; i++) {
              const k = 4 * (j * a.width + i);
              if (
                Math.abs(a.data[k] - b.data[k]) +
                  Math.abs(a.data[k + 1] - b.data[k + 1]) +
                  Math.abs(a.data[k + 2] - b.data[k + 2]) >
                32
              )
                n++;
            }
          return n;
        });
      },
      { original: original.toString('base64'), painted: painted.toString('base64'), rects },
    );
  }
  const [badge, text, gap] = await regions(base, active, [
    [0, 0, 36, 36],
    [49, 0, 145, 42],
    [260, 0, 70, 66],
  ]);
  assert.ok(badge > 6 && text > 20, 'Paint follows the visible badge and text: ' + [badge, text, gap]);
  assert.equal(gap, 0, 'Empty grid space stays clear');
  const [corner, edge] = await regions(cardBase, cardPick, [
    [0, 0, 3, 3],
    [60, 0, 50, 3],
  ]);
  assert.equal(corner, 0);
  assert.ok(edge > 35, 'Top edge is framed inside the rounded card');
  await number.click();
  await app.locator('#reserve span').click();
  await app.locator('#refund').click();
  await app.locator('#refund').click();
  await page.getByRole('button', { name: 'Use 2 items', exact: true }).waitFor();
  await capture('pick-multiple');
  await app.locator('#reserve').focus();
  await app.locator('#reserve').press('Control+Enter');
  await openDetails(page);
  await page.locator('#chosen-items [data-selected-leaf]').nth(1).waitFor();
  assert.equal(await app.locator('body').evaluate(() => window.activations), 0);
  const wording = 'Compare the spacing and colors of these controls.';
  await closeDetails(page);
  await page.locator('#task').fill(wording);
  await click('Preview request');
  await page.locator('#request-preview').waitFor();
  const brief = await page.locator('#request-text').innerText();
  assert.match(brief, /Selected items · 2/);
  assert.match(brief, /1\. 1 · Coverage · index.html/);
  assert.match(brief, /2\. Reserve parcel · index.html/);
  assert.equal((brief.match(/Measured (?:span|button) · viewport/g) ?? []).length, 2);
  await click('Close preview');
  await click('Edit group');
  await app.locator('#refund').click();
  await click('Cancel selection');
  assert.equal(await page.locator('#chosen-items [data-selected-leaf]').count(), 2);
  assert.equal(await page.locator('#task').inputValue(), wording);
  await click('Edit group');
  await app.locator('#refund').focus();
  await app.locator('#refund').press('Enter');
  await click('Use 3 items');
  await openDetails(page);
  await page.locator('#chosen-items [data-selected-leaf]').nth(2).waitFor();
  await click('Remove 1 · Coverage');
  assert.equal(await page.locator('#task').inputValue(), wording);
  await page.waitForFunction(
    () =>
      document.querySelector('#brief-state').textContent.includes('Prepared locally') &&
      !document.querySelector('#desk-message').textContent,
  );
  await accessibility(page, 'Multi-item coding desk');
  await capture('request');
  await chooseAssistant(page, 'codex');
  await click('Send');
  const answer = page.locator('.chat-assistant .chat-prose').last();
  await answer.waitFor({ timeout: 90000 });
  assert.match(await answer.innerText(), /Reserve parcel and Refund parcel/);
  await page.locator('#task').fill(wording);
  await openProjectView(page, 'work');
  await click('Choose items');
  await app.locator('.tilted').hover();
  await app
    .locator('.tilted')
    .evaluate((e) => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
  assert.ok(
    await app
      .locator('.tilted')
      .evaluate((e) =>
        e.getAnimations().some((a) => a.effect.getKeyframes().some((k) => k.outlineColor)),
      ),
  );
  await click('Source files');
  assert.equal(await page.locator('.pick-tray').count(), 0);
  assert.equal(
    await app
      .locator('html')
      .evaluate(
        (e) =>
          e
            .getAnimations({ subtree: true })
            .filter((a) => a.effect?.getKeyframes().some((k) => k.outlineColor)).length,
      ),
    0,
  );
  await page.getByRole('treeitem', { name: 'Open folder .qa', exact: true }).click();
  await page.getByRole('treeitem', { name: '.qa/card-after-1440.png', exact: true }).click();
  await page.waitForFunction(() => document.querySelector('.media-stage img')?.naturalWidth === 540);
  await click('Actual size');
  assert.ok(await page.locator('.media-stage.actual-size').isVisible());
  await click('Enlarge image');
  await page.getByRole('dialog', { name: /enlarged/ }).waitFor();
  await click('Close image');
  await capture('image');
  await page.getByRole('treeitem', { name: 'demo.webm', exact: true }).click();
  const video = page.locator('.media-stage video');
  await video.waitFor();
  await page.waitForFunction(() => document.querySelector('video')?.videoWidth === 128);
  assert.equal(await video.evaluate((v) => v.autoplay), false);
  await video.evaluate(
    (v) =>
      new Promise((resolve, reject) => {
        v.addEventListener('seeked', resolve, { once: true });
        v.addEventListener('error', reject, { once: true });
        v.currentTime = 1;
      }),
  );
  await video.evaluate(async (v) => {
    v.muted = true;
    await v.play();
  });
  await page.waitForFunction(() => document.querySelector('video')?.currentTime > 1.1);
  await video.evaluate((v) => v.pause());
  await capture('video');
  await page.getByRole('treeitem', { name: 'selection-image.tiff', exact: true }).click();
  await page.waitForFunction(
    () => document.querySelector('.media-stage img')?.naturalWidth === 16,
    null,
    { timeout: 35000 },
  );
  await page.getByRole('treeitem', { name: 'selection-motion.avi', exact: true }).click();
  await page.waitForFunction(() => document.querySelector('video')?.videoWidth === 96, null, {
    timeout: 65000,
  });
  await video.evaluate(async (v) => {
    v.muted = true;
    await v.play();
  });
  await page.waitForFunction(() => document.querySelector('video')?.currentTime > 0.15);
  await video.evaluate((v) => v.pause());
  await page.getByRole('treeitem', { name: 'icon.svg', exact: true }).click();
  await click('Read SVG source');
  const svgSource = page.locator('#files').getByRole('region', { name: 'Source excerpt' });
  await svgSource.waitFor();
  assert.match(await svgSource.innerText(), /<svg\b/i);
  await click('View image');
  assert.equal(await page.getByRole('button', { name: 'Runtime plan', exact: true }).count(), 0);
  await page.locator('#run-state').click();
  await page.getByRole('dialog', { name: 'Run details' }).waitFor();
  assert.doesNotMatch(await page.locator('#plan').innerText(), /HTML \/ browser runtime/);
  await capture('run-details', page.locator('#run-details'));
  await accessibility(page, 'Contextual run details');
  await page.locator('#plan').getByRole('button', { name: 'index.html' }).click();
  await page.getByRole('heading', { name: 'index.html', exact: true }).waitFor();
  assert.doesNotMatch(await page.locator('#feedback').innerText(), /Select an item/);
  await click('Add file to request');
  await click('Use 1 file');
  await openDetails(page);
  await page.locator('#chosen-items [data-selected-leaf]').nth(2).waitFor();
  assert.equal(await page.locator('#task').inputValue(), wording);
  assert.equal(await page.locator('.chat-assistant .chat-prose').count(), 1);
  await page.getByRole('button', { name: /Open source for Refund parcel/ }).click();
  await page.getByRole('heading', { name: 'index.html', exact: true }).waitFor();
  await click('Coding desk');
  assert.equal(await page.locator('#chosen-items [data-selected-leaf]').count(), 3);
  console.log(
    'Verified native input suppression, painted pixels, multiple verified locations, draft preservation, image inspection, video seeking and playback, and contextual run diagnostics.',
  );
}
