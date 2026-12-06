import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { mountedFiles } from './image-entry-cases.mjs';
import { writeFixture } from './service-fixture.mjs';
import { openDetails, openProjectView } from './conversation-steps.js';

export async function imageEntryDesktopJourney(page, state, click) {
  const root = path.join(state, 'board-images'),
    files = mountedFiles();
  const same =
    '<title>Departures</title>\n<h1>Departure board</h1>\n<button>Inspect departure</button><label>Working note<input></label>';
  files['compose.yaml'] = files['compose.yaml']
    .replace('php:8.3-cli', 'python:3.12.12-slim-bookworm')
    .replace(
      '["php", "-S", "0.0.0.0:8129", "-t", "/board"]',
      '["python", "-m", "http.server", "8130", "--directory", "/board"]',
    );
  files['rail/index.html'] = same;
  files['ferry/index.html'] = same;
  await writeFixture(fs, path, root, files);
  await click('Enter a path');
  await page.getByLabel('Project folder', { exact: true }).fill(root);
  await click('Open folder');
  const rows = [];
  for (const [service, port] of [
    ['ferry', 8130],
    ['rail', 8130],
  ]) {
    const choice = page.getByRole('button', { name: new RegExp(service + ':' + port) });
    const launchResponse = () =>
      page.waitForResponse(
        (r) => r.url().endsWith('/studio-api/launch') && r.request().method() === 'POST',
      );
    if (rows.length) {
      const draft = page
        .frameLocator('#application-frame')
        .getByRole('textbox', { name: 'Working note' });
      await draft.fill('keep my departure note');
      await page.locator('#switch-application').click();
      await page.route(
        '**/studio-api/launch',
        (route) =>
          route.fulfill({
            status: 409,
            contentType: 'application/json',
            body: JSON.stringify({ error: 'The test switch was declined.' }),
          }),
        { times: 1 },
      );
      const rejected = launchResponse();
      await choice.click();
      assert.equal((await rejected).status(), 409);
      await page.waitForFunction(
        () => document.querySelector('#feedback')?.textContent === 'The test switch was declined.',
      );
      assert.equal(await draft.inputValue(), 'keep my departure note');
      assert.equal(await page.locator('#application-frame').isVisible(), true);
      assert.equal(await page.locator('#application-dialog').isVisible(), true);
      // Reproduce a dropped state read when the previous ETag still describes the server.
      await page.waitForResponse((r) => r.url().endsWith('/studio-api/state') && r.status() === 304);
      let interrupted = false,
        firstStatus = true;
      const recovered = Promise.withResolvers(),
        url = '**/studio-api/state';
      const observe = async (route) => {
        if (interrupted && firstStatus) {
          firstStatus = false;
          await route.fulfill({
            status: 503,
            contentType: 'application/json',
            body: JSON.stringify({ error: 'State temporarily unavailable' }),
          });
          return;
        }
        if (interrupted) recovered.resolve(route.request().headers()['if-none-match'] ?? null);
        await route.continue();
      };
      await page.route(url, observe);
      try {
        await page.route(
          '**/studio-api/launch',
          (route) => {
            interrupted = true;
            return route.fulfill({
              status: 409,
              contentType: 'application/json',
              body: JSON.stringify({ error: 'Second switch was declined.' }),
            });
          },
          { times: 1 },
        );
        await choice.click();
        await page.waitForFunction(
          () => document.querySelector('#feedback')?.textContent === 'Second switch was declined.',
        );
        // A conditional 304 would leave the retired frame hidden indefinitely.
        assert.equal(
          await recovered.promise,
          null,
          'Recovery must fetch the current state after both responses are lost',
        );
        await draft.waitFor({ state: 'visible' });
        assert.equal(await draft.inputValue(), 'keep my departure note');
      } finally {
        await page.unroute(url, observe);
      }
    }
    const launched = launchResponse();
    if (rows.length) {
      const submitted = Promise.withResolvers(),
        hold = Promise.withResolvers();
      await page.route(
        '**/studio-api/launch',
        async (route) => {
          submitted.resolve();
          await hold.promise;
          await route.continue();
        },
        { times: 1 },
      );
      try {
        await choice.click();
        await submitted.promise;
        assert.equal(await page.locator('#work').getAttribute('aria-busy'), 'true');
        assert.equal(await page.locator('#application-frame').isVisible(), false);
      } finally {
        hold.resolve();
      }
    } else await choice.click();
    assert.equal((await launched).status(), 200);
    const frame = page.frameLocator('#application-frame'),
      control = frame.getByRole('button', { name: 'Inspect departure' });
    await control.waitFor({ timeout: 300000 });
    assert.equal(await control.getAttribute('data-tracecode-file'), service + '/index.html');
    await click('Choose items');
    await page.locator('.pick-tray[data-ready=true]').waitFor();
    await control.click();
    await click('Use 1 item');
    await openDetails(page);
    const details = page.locator('#chat-context-dialog');
    await details.getByRole('heading', { name: 'Source ranges' }).waitFor();
    const file = service + '/index.html';
    await details
      .getByRole('button', { name: new RegExp(file.replace('.', '\\.') + '(?:\\s|·|:)') })
      .first()
      .waitFor();
    rows.push({ service, port, source: file });
    await openProjectView(page, 'work');
  }
  console.log(
    JSON.stringify({
      nativeImageSelections: rows,
      identicalDocuments: true,
      previousPreviewUnavailableDuringSwitch: true,
      rejectedSwitchPreservedInput: true,
      lostStatusResponseRecovered: true,
    }),
  );
}
