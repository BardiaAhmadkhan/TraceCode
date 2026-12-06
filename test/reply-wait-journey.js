import assert from 'node:assert/strict';
import path from 'node:path';
import { mkdir, writeFile } from 'node:fs/promises';
import { accessibility } from './workbench-design.js';
import { chooseAssistant } from './conversation-steps.js';

async function checkWaitingLayout(reply) {
  const layout = await reply.evaluate((row) => {
    const bounds = (element) => element.getBoundingClientRect().toJSON();
    const scene = row.querySelector('.reply-wait');
    const drawing = scene.querySelector('canvas');
    const wave = bounds(drawing);
    const caption = bounds(scene.querySelector('figcaption'));
    const character = scene.querySelector('.assistant-character');
    const style = getComputedStyle(character);
    const [ox, oy] = style.transformOrigin.split(' ').map(parseFloat);
    const transform = new DOMMatrixReadOnly(style.transform === 'none' ? undefined : style.transform);
    const unit = parseFloat(style.width) / 96;
    const footY = character.classList.contains('character-mica') ? 69 : 70;
    const ink = drawing.getContext('2d');
    const sx = drawing.width / wave.width,
      sy = drawing.height / wave.height;
    // Compare the rendered toes with actual canvas ink in the same frame.
    const contacts = [36, 52].map((toe) => {
      const p = new DOMPoint(toe * unit - ox, footY * unit - oy).matrixTransform(transform);
      const x = Math.round((parseFloat(style.left) + ox + p.x) * sx);
      const y = Math.round((parseFloat(style.top) + oy + p.y) * sy);
      const pixels = ink.getImageData(x - 1, y - 1, 3, 3).data;
      return pixels.some((value, index) => index % 4 === 3 && value > 40);
    });
    const separateCaption = getComputedStyle(scene.querySelector('figcaption')).gridRowStart === '2';
    const left = Math.max(0, Math.floor((caption.left - wave.left) * sx));
    const top = Math.max(0, Math.floor((caption.top - wave.top) * sy));
    const right = Math.min(drawing.width, Math.ceil((caption.right - wave.left) * sx));
    const bottom = Math.min(drawing.height, Math.ceil((caption.bottom - wave.top) * sy));
    const inkUnderCaption =
      right > left &&
      bottom > top &&
      ink
        .getImageData(left, top, right - left, bottom - top)
        .data.some((value, index) => index % 4 === 3 && value > 16);
    return {
      contacts,
      wave,
      caption,
      inkUnderCaption,
      separateCaption,
      author: bounds(character),
      scene: bounds(scene),
      edge: row.getBoundingClientRect().right,
    };
  });
  const { contacts, wave, caption, inkUnderCaption, separateCaption, scene, edge } = layout;
  assert.deepEqual(contacts, [true, true], 'Both feet rest on the painted wire.');
  assert.ok(wave.width > 0 && wave.height > 0 && scene.right <= edge + 1);
  assert.ok(
    caption.left >= scene.left &&
      caption.right <= scene.right + 1 &&
      caption.bottom <= scene.bottom + 1,
  );
  assert.equal(inkUnderCaption, false, 'The lettering has clear space throughout the drawing.');
  assert.ok(separateCaption ? caption.top >= wave.bottom - 1 : caption.top < wave.bottom);
  return layout;
}

// Capture the composited desktop pixels, including the DOM character and caption.
// Copying just the wire's canvas would omit both from an otherwise valid recording.
async function recordScene(page, subject, destination) {
  // Keep the original colors and capture times when making a lossless design preview.
  const frames = process.env.TRACECODE_WAIT_FRAME_DIR;
  if (frames) await mkdir(frames, { recursive: true });
  const box = await subject.boundingBox();
  const clip = {
    x: Math.floor(box.x),
    y: Math.floor(box.y),
    width: Math.ceil(box.width),
    height: Math.ceil(box.height),
    scale: 1,
  };
  const cdp = await page.context().newCDPSession(page);
  const recorder = await page.evaluateHandle(({ width, height }) => {
    const screen = document.createElement('canvas');
    screen.width = width;
    screen.height = height;
    const ink = screen.getContext('2d');
    const stream = screen.captureStream(30);
    const video = new MediaRecorder(stream, { mimeType: 'video/webm' });
    const chunks = [];
    video.ondataavailable = (event) => chunks.push(event.data);
    const stopped = new Promise((resolve) => {
      video.onstop = resolve;
    });
    return {
      async paint(data) {
        const image = new Image();
        image.src = 'data:image/png;base64,' + data;
        await image.decode();
        ink.drawImage(image, 0, 0, width, height);
        if (video.state === 'inactive') video.start();
      },
      async finish() {
        video.stop();
        await stopped;
        return [...new Uint8Array(await new Blob(chunks).arrayBuffer())];
      },
      close() {
        for (const track of stream.getTracks()) track.stop();
      },
    };
  }, clip);
  try {
    const start = performance.now();
    do {
      const { data } = await cdp.send('Page.captureScreenshot', { format: 'png', clip });
      if (frames) {
        const name = String(Math.round(performance.now() - start)).padStart(6, '0') + '.png';
        await writeFile(path.join(frames, name), Buffer.from(data, 'base64'));
      }
      await recorder.evaluate((r, png) => r.paint(png), data);
      await new Promise((resolve) => setTimeout(resolve, 25));
    } while (performance.now() - start < 6500);
    const video = await recorder.evaluate((r) => r.finish());
    await writeFile(destination, Buffer.from(video));
  } finally {
    await recorder.evaluate((r) => r.close());
    await recorder.dispose();
    await cdp.detach();
  }
}

// Drive the actual Studio polling protocol at controlled boundaries, including a
// draft-only revision with no new persisted turns. No assistant account is contacted.
export async function replyWaitJourney(page, shots, mode = 'after') {
  let rev = 1,
    phase = 'working',
    draft = '',
    blocks = [],
    remote = false,
    active = true,
    queries = 0;
  const pic = async (name) => {
    if (shots) await page.screenshot({ path: path.join(shots, name + '.png') });
  };
  const id = 'wait-fixture';
  await page.route('**/studio-api/review/chatState', async (route) => {
    const { provider, known } = route.request().postDataJSON();
    const row = {
      id,
      provider,
      rev,
      at: new Date(2026, 10, 26, 14, 20).getTime(),
      task: 'Can you check that it comes back to the starting point?',
      phase,
      blocks,
    };
    const previous = {
      id: 'earlier-orbit-question',
      provider,
      rev: 1,
      at: row.at - 60000,
      task: 'What happens when I advance the orbit?',
      phase: 'complete',
      blocks: [
        {
          kind: 'text',
          text: 'Each click moves the probe to the next marker and updates its bearing.',
        },
      ],
    };
    queries++;
    await route.fulfill({
      json: {
        order: [previous.id, id],
        turns: [previous, row].filter((turn) => known?.[turn.id] !== turn.rev),
        live: active ? { id, provider, phase, rev, draft, elsewhere: remote } : null,
      },
    });
  });
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await page.getByRole('button', { name: /Orbital survey/ }).click();
  await page.locator('[data-tab="coding"]').click();
  const wait = page.locator('.reply-wait'),
    canvas = wait.locator('canvas');
  const bytes = () => canvas.evaluate((n) => n.toDataURL());
  if (mode === 'before') {
    await page.getByText('Working…', { exact: true }).waitFor();
    await pic('waiting-before');
    return;
  }
  await wait.waitFor();
  const initial = await bytes();
  await page.waitForFunction(
    (start) => document.querySelector('.reply-wait canvas')?.toDataURL() !== start,
    initial,
  );
  await pic('waiting');
  const reply = page.locator('.chat-turn').last().locator('.chat-assistant');
  if (shots) await reply.screenshot({ path: path.join(shots, 'waiting-detail.png') });
  if (shots) {
    await recordScene(page, wait, path.join(shots, 'waiting-motion.webm'));
  }
  if (shots) {
    const sample = await canvas.evaluate(
      (art) =>
        new Promise((resolve) => {
          const gaps = [];
          let first, previous, signature;
          function sampleFrame(now) {
            if (first === undefined) first = now;
            const value = art.toDataURL();
            if (value !== signature) {
              if (previous !== undefined) gaps.push(now - previous);
              signature = value;
              previous = now;
            }
            if (now - first < 2400) {
              requestAnimationFrame(sampleFrame);
              return;
            }
            const ordered = gaps.toSorted((a, b) => a - b);
            resolve({
              durationMs: Math.round(now - first),
              changedFrames: gaps.length,
              medianGapMs: Math.round(10 * ordered[Math.floor(ordered.length / 2)]) / 10,
            });
          }
          requestAnimationFrame(sampleFrame);
        }),
    );
    assert.ok(sample.changedFrames > 3);
    await writeFile(path.join(shots, 'motion-sample.json'), JSON.stringify(sample) + '\n');
  }
  if (mode === 'reference') return;
  const desktopLayout = await checkWaitingLayout(reply);
  assert.equal(desktopLayout.separateCaption, false);
  const character = wait.locator('.assistant-character');
  const pose = () => character.evaluate((n) => n.style.transform);
  await page.waitForFunction(
    (original) =>
      document.querySelector('.reply-wait .assistant-character')?.style.transform !== original,
    await pose(),
  );
  assert.deepEqual(
    (await checkWaitingLayout(reply)).caption,
    desktopLayout.caption,
    'The lettering stays still during the weight transfer.',
  );
  const avatar = await reply.getByRole('img', { name: 'Codex', exact: true }).elementHandle();
  assert.ok(avatar);
  const originalViewport = page.viewportSize();
  const originalSize = await page.evaluate(() => document.documentElement.style.fontSize);
  try {
    await page.setViewportSize({ width: 860, height: 820 });
    await page.evaluate(() => {
      document.documentElement.style.fontSize = '250%';
    });
    await wait.scrollIntoViewIfNeeded();
    await wait.evaluate(async (scene) => {
      const transcript = scene.closest('.chat-scroll');
      transcript.scrollTop = transcript.scrollHeight;
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    });
    const enlargedLayout = await checkWaitingLayout(reply);
    assert.equal(
      enlargedLayout.separateCaption,
      true,
      'The caption clears the illustration at large text sizes in a narrow desktop window.',
    );
    const visibleScene = await wait.evaluate((scene) => {
      const area = scene.closest('.chat-scroll').getBoundingClientRect();
      const box = scene.getBoundingClientRect();
      const label = scene.querySelector('figcaption').getBoundingClientRect();
      const hit = document.elementFromPoint(label.left + label.width / 2, label.top + label.height / 2);
      return {
        top: box.top - area.top,
        bottom: area.bottom - box.bottom,
        pane: area.height,
        figure: box.height,
        labelVisible: scene.contains(hit),
      };
    });
    assert.ok(
      visibleScene.top >= -1 && visibleScene.bottom >= -1 && visibleScene.labelVisible,
      'Both the character and the caption fit between the toolbar and composer. ' +
        JSON.stringify(visibleScene),
    );
    if (shots) await wait.screenshot({ path: path.join(shots, 'waiting-large-text.png') });
  } finally {
    await page.evaluate((size) => {
      document.documentElement.style.fontSize = size;
    }, originalSize);
    await page.setViewportSize(originalViewport);
  }
  if (shots) await writeFile(path.join(shots, 'waiting-layout.json'), JSON.stringify(desktopLayout));
  assert.equal(await wait.getByRole('button').count(), 0);
  const checkpoint = queries,
    composer = page.locator('#task');
  await composer.focus();
  await canvas.hover({ position: { x: 31, y: 15 } });
  await page.waitForTimeout(950);
  assert.notEqual(await bytes(), initial);
  assert.ok(queries > checkpoint);
  assert.ok(await composer.evaluate((n) => document.activeElement === n));
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
  const still = await bytes();
  const stillPose = await pose();
  await canvas.hover();
  await page.waitForTimeout(560);
  assert.equal(await bytes(), still, 'Reduced motion also suppresses pointer motion.');
  assert.equal(await pose(), stillPose);
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await page.waitForFunction(
    (last) => document.querySelector('.reply-wait canvas')?.toDataURL() !== last,
    still,
  );
  await accessibility(page, 'Animated conversation waiting state');
  draft = 'The orbit path is now easier to follow.';
  await page.getByText(draft, { exact: true }).waitFor();
  await wait.waitFor({ state: 'detached' });
  assert.ok(
    await avatar.evaluate((n) => n.isConnected),
    'Streaming keeps the original author in place.',
  );
  await avatar.dispose();
  await page.emulateMedia({ reducedMotion: 'reduce' });
  draft = '';
  await wait.waitFor();
  const reduced = await bytes();
  await page.waitForTimeout(620);
  assert.equal(await bytes(), reduced);
  phase = 'waiting';
  rev++;
  blocks = [
    {
      id: 'ask',
      kind: 'permission',
      phase: 'waiting',
      title: 'Change project files',
      explanation: {
        what: 'Update the selected project file.',
        why: 'This applies the requested change.',
        effect: 'The file contents will change.',
      },
      scope: 'Applies to this file in the open project.',
      effects: ['It may change a project file.'],
    },
  ];
  await composer.focus();
  const allow = page.getByRole('button', { name: 'Allow once' });
  await allow.waitFor();
  await wait.waitFor({ state: 'detached' });
  assert.ok(await composer.evaluate((n) => document.activeElement === n));
  await pic('permission');
  await accessibility(page, 'Permission in a conversation');
  phase = 'working';
  rev++;
  blocks = [{ ...blocks[0], phase: 'allowed' }];
  await wait.waitFor();
  assert.equal(await wait.locator('.assistant-character[aria-hidden="true"]').count(), 1);
  assert.equal(await reply.getByRole('img', { name: 'Codex', exact: true }).count(), 1);
  assert.ok(
    await wait.evaluate(
      (n) =>
        n.parentElement.matches('.chat-assistant') &&
        n.getBoundingClientRect().top >=
          n.parentElement.querySelector('.chat-blocks').getBoundingClientRect().bottom - 1,
    ),
    'A resumed wait stays below the permission receipt.',
  );
  remote = true;
  await wait.waitFor({ state: 'detached' });
  await page.getByText(/reply is in progress in another TraceCode window/).waitFor();
  remote = false;
  rev++;
  blocks.push({
    kind: 'text',
    text: 'Updated the orbit path. The probe returned to its starting point after 24 advances.',
  });
  await page.getByText(/Updated the orbit path/).waitFor();
  assert.equal(await wait.count(), 0);
  phase = 'complete';
  active = false;
  rev++;
  await page.locator('#chat-stop').waitFor({ state: 'hidden' });
  await pic('conversation');
  await accessibility(page, 'Completed conversation');
  active = true;
  phase = 'working';
  blocks = [];
  rev++;
  await wait.waitFor();
  blocks = [
    {
      kind: 'remote',
      href: 'https://example.invalid/orbit.png',
      mediaKind: 'image',
      caption: 'Orbit drawing',
    },
  ];
  rev++;
  await page.getByRole('link', { name: 'Orbit drawing' }).waitFor();
  await wait.waitFor({ state: 'detached' });
  blocks = [
    {
      kind: 'question',
      id: 'choice',
      phase: 'waiting',
      text: 'Which orbit should change?',
      options: ['Outer'],
    },
  ];
  phase = 'waiting';
  rev++;
  await page.getByRole('button', { name: 'Outer' }).waitFor();
  assert.equal(await wait.count(), 0);
  phase = 'working';
  blocks = [{ ...blocks[0], phase: 'answered', answer: 'Outer' }];
  rev++;
  await wait.waitFor();
  active = false;
  phase = 'stopped';
  rev++;
  await page.getByText('Stopped', { exact: true }).waitFor();
  await wait.waitFor({ state: 'detached' });
  phase = 'failed';
  rev++;
  await page.getByText('Couldn’t finish', { exact: true }).waitFor();
  assert.equal(await wait.count(), 0);
  blocks = [];
  phase = 'complete';
  rev++;
  await chooseAssistant(page, 'claude');
  await page.locator('#chat-provider .character-mica').waitFor();
  active = true;
  phase = 'working';
  rev++;
  await wait.waitFor();
  await reply.getByRole('img', { name: 'Claude Code', exact: true }).waitFor();
  await checkWaitingLayout(reply);
  if (shots) await reply.screenshot({ path: path.join(shots, 'waiting-mica.png') });
  console.log(
    'Both assistant characters meet the wire. Moving and reduced-motion frames, large text, keyboard focus, streamed text, decisions, media, resumed waits and completion passed.',
  );
}
