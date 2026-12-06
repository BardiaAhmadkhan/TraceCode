import assert from 'node:assert/strict';

// These two functions run in separate browser documents so a real pointer
// event can reach the project while only the acknowledgement is delayed.
function peerScript() {
  const documentId = crypto.randomUUID();
  let request,
    armed = false;
  window.activations = 0;
  window.handshakes = 0;
  window.ack = () => {
    armed = true;
    parent.postMessage(
      { type: 'tracecode.picker-ready', key: request.key, documentId },
      location.origin,
    );
  };
  addEventListener('message', (event) => {
    if (event.data.type === 'tracecode.picker') {
      request = event.data;
      window.handshakes++;
      if (location.search) window.ack();
    } else if (event.data.type === 'tracecode.picker-stop') {
      armed = false;
      parent.postMessage({ type: 'tracecode.picker-stopped', key: event.data.key }, location.origin);
    }
  });
  document.querySelector('button').onclick = () => {
    if (!armed) {
      window.activations++;
      return;
    }
    parent.postMessage(
      {
        type: 'tracecode.picked',
        key: request.key,
        id: crypto.randomUUID(),
        src: { label: 'Reserve' },
      },
      location.origin,
    );
  };
}
async function hostScript() {
  const { createPreviewPicker } = await import('/studio/preview-picker.js');
  const frame = document.querySelector('iframe'),
    single = document.querySelector('#one');
  window.commits = 0;
  const picker = createPreviewPicker({
    projectId: () => 'test',
    currentRun: () => 'run',
    chosen: () => [],
    resolve: async () => ({ selection: { kind: 'source', file: 'index.html', line: 1 } }),
    commit: () => window.commits++,
    returnToDesk: () => {},
  });
  addEventListener('message', (e) => picker.receive(e));
  single.onclick = () => picker.start(frame, single, { id: 'run', preview: location.origin });
}
export async function pickerReadiness(context, origin) {
  const page = await context.newPage();
  try {
    function serve(pattern, body, script) {
      return page.route(pattern, (r) =>
        r.fulfill({
          contentType: 'text/html',
          body: body + '<script type="module">(' + script.toString() + ')();</script>',
        }),
      );
    }
    await serve(
      '**/picker-peer*',
      '<button style="width:180px;height:70px">Reserve</button>',
      peerScript,
    );
    await serve(
      '**/picker-host',
      '<link rel="stylesheet" href="/studio/studio.css"><button id="one">Choose</button><iframe src="/picker-peer"></iframe>',
      hostScript,
    );
    await page.goto(origin + '/picker-host');
    const reserve = page.frameLocator('iframe').getByRole('button', { name: 'Reserve' });
    const choose = page.getByRole('button', { name: 'Choose', exact: true });
    const ready = page.locator('.pick-tray[data-ready=true]');
    const peer = () => page.frames().find((f) => f.url().includes('/picker-peer'));
    await reserve.waitFor();
    await page.waitForFunction(() => typeof document.querySelector('#one').onclick === 'function');
    async function point() {
      const box = await reserve.boundingBox();
      await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
    }
    await choose.click();
    await peer().waitForFunction(() => window.handshakes === 1);
    await point();
    assert.equal(
      await peer().evaluate(() => window.activations),
      0,
      'Connecting the picker must not activate the project button',
    );
    await peer().evaluate(() => window.ack());
    await ready.waitFor();
    await page.locator('iframe').dispatchEvent('load');
    await peer().waitForFunction(() => window.handshakes === 2);
    await peer().evaluate(() => window.ack());
    await ready.waitFor();
    await point();
    assert.equal(await page.evaluate(() => window.commits), 0);
    await page.getByRole('button', { name: 'Use 1 item', exact: true }).click();
    await page.waitForFunction(() => window.commits === 1);
    await choose.click();
    await page.getByRole('button', { name: 'Cancel selection' }).click();
    // The preview stays inert until its picker confirms that it released input.
    await page.waitForFunction(() => !document.querySelector('iframe').inert);
    await point();
    await peer().waitForFunction(() => window.activations === 1);
    await choose.click();
    await peer().waitForFunction(() => window.handshakes >= 4);
    await peer().evaluate(() => window.ack());
    await ready.waitFor();
    await page.locator('iframe').evaluate((f) => (f.src = '/picker-peer?new-document'));
    await ready.waitFor();
    await peer().waitForFunction(() => window.handshakes > 0);
    await page.getByRole('button', { name: 'Cancel selection' }).click();
    await page.waitForFunction(() => !document.querySelector('iframe').inert);
  } finally {
    await page.close();
  }
}
