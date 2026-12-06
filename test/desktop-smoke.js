import {
  openProjectView,
  deskClick,
  openDetails,
  closeDetails,
  chooseAssistant,
} from './conversation-steps.js';
import assert from 'node:assert/strict';
import { spawn, execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { accessibility } from './workbench-design.js';
import pkg from '../package.json' with { type: 'json' };
import { inspectWarehouse } from './inspection-views.js';
import { studioJourney } from './studio-journey.js';
import { assistantJourney } from './assistant-journey.js';

const windows = process.platform === 'win32';
if (!windows && !['linux', 'darwin'].includes(process.platform))
  throw Error('Unsupported desktop test host.');
const { desktopExecutable } = await import('../desktop/package-posix.mjs');
const root = fileURLToPath(new URL('../', import.meta.url)),
  exe =
    process.env.TRACECODE_TEST_EXE ??
    (windows
      ? path.join(root, 'output/desktop/win-x64-' + pkg.version, 'TraceCode.exe')
      : desktopExecutable(root, pkg.version, process.platform, process.arch));
if (!existsSync(exe)) throw new Error('Build the native host first.');
const state = await mkdtemp(path.join(os.tmpdir(), 'tracecode-desktop-test-')),
  shots = process.env.TRACECODE_SCREENSHOTS;
const reserve = createServer().listen(0, '127.0.0.1');
await new Promise((r) => reserve.on('listening', r));
const port = reserve.address().port;
await new Promise((r) => reserve.close(r));
const pause = (ms) => new Promise((r) => setTimeout(r, ms));
const env = Object.fromEntries(
  Object.entries(process.env).filter(
    ([k]) => !/(ANTHROPIC|OPENAI|CLAUDE|CODEX|AZURE.*KEY|AWS_)/i.test(k),
  ),
);
Object.assign(env, {
  TRACECODE_NODE: process.execPath,
  TRACECODE_DESKTOP_STATE: state,
  CODEX_HOME: path.join(state, 'codex'),
  CLAUDE_CONFIG_DIR: path.join(state, 'claude'),
  CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
  ANTHROPIC_BASE_URL: 'http://127.0.0.1:1',
  OPENAI_BASE_URL: 'http://127.0.0.1:1/v1',
  WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: '--remote-debugging-port=' + port,
});
await mkdir(env.CODEX_HOME);
await mkdir(env.CLAUDE_CONFIG_DIR);
let answerFixture;
if (
  process.env.TRACECODE_SOURCE_WORKSPACE === 'clients' ||
  process.env.TRACECODE_REASONING_JOURNEY ||
  process.env.TRACECODE_VERSION_JOURNEY ||
  process.env.TRACECODE_CONTINUITY_JOURNEY === 'clients' ||
  process.env.TRACECODE_REFACTOR_JOURNEY === 'clients' ||
  process.env.TRACECODE_SEQUENCE_JOURNEY === 'clients' ||
  process.env.TRACECODE_DESKTOP_TEST_CLIENTS === '1' ||
  process.env.TRACECODE_CHAT_JOURNEY ||
  process.env.TRACECODE_ASSISTANTS === 'after' ||
  process.env.TRACECODE_COLLECTION_JOURNEY === 'after' ||
  process.env.TRACECODE_MIXED_SELECTION === 'after' ||
  process.env.TRACECODE_PICK_JOURNEY === 'after'
) {
  answerFixture =
    process.env.TRACECODE_REASONING_JOURNEY || process.env.TRACECODE_VERSION_JOURNEY
      ? await (
          await import('./chat-endpoint.js')
        ).chatEndpoint({
          versions: path.join(state, 'Examples', 'orbit'),
          reasoning: process.env.TRACECODE_REASONING_JOURNEY,
          repeatVersions: process.env.TRACECODE_VERSION_JOURNEY === 'repeat',
        })
      : process.env.TRACECODE_CHAT_JOURNEY
        ? await (
            await import('./chat-endpoint.js')
          ).chatEndpoint({
            externalCommand: process.env.TRACECODE_CHAT_JOURNEY === 'claude',
            gallery: true,
            actionProject: () => path.join(state, 'Orbital survey'),
          })
        : await (await import('./provider-streams.js')).startQuestionEndpoint();
  const url = answerFixture.url;
  Object.assign(env, {
    OPENAI_API_KEY: 'fixture-only',
    ANTHROPIC_API_KEY: 'fixture-only',
    ANTHROPIC_BASE_URL: url,
    OPENAI_BASE_URL: url + '/v1',
    DISABLE_TELEMETRY: '1',
  });
  await writeFile(
    path.join(env.CODEX_HOME, 'config.toml'),
    [
      'model_provider="tracecode_fixture"',
      '[model_providers.tracecode_fixture]',
      'name="TraceCode test fixture"',
      'wire_api="responses"',
      'base_url=' + JSON.stringify(url + '/v1'),
      'supports_websockets=false',
      'env_key="OPENAI_API_KEY"',
    ].join('\n'),
  );
}
if (shots) await mkdir(shots, { recursive: true });
let app, browser, page;
try {
  app = spawn(
    exe,
    windows ? [] : ['--remote-debugging-address=127.0.0.1', '--remote-debugging-port=' + port],
    { env, stdio: windows ? 'ignore' : ['ignore', 'ignore', 'inherit'], windowsHide: true },
  );
  app.on('error', (e) => console.error('Could not start the packaged desktop:', e.message));
  let url = 'http://127.0.0.1:' + port;
  for (let i = 0; i < 180; i++) {
    if (app.exitCode !== null) throw new Error('Native window exited with ' + app.exitCode);
    if (
      await fetch(url + (windows ? '/json/version' : '/json/list'))
        .then(
          async (v) =>
            v.ok &&
            (windows ||
              (await v.json()).some(
                (tab) =>
                  tab.type === 'page' &&
                  tab.title === 'Project Studio · TraceCode' &&
                  /^http:\/\/127\.0\.0\.1:\d+\/studio$/.test(tab.url),
              )),
        )
        .catch(() => false)
    )
      break;
    await pause(250);
  }
  browser = await chromium.connectOverCDP(url);
  for (let i = 0; i < 100; i++) {
    page = browser
      .contexts()[0]
      ?.pages()
      .find((p) => p.url().endsWith('/studio'));
    if (page) break;
    await pause(150);
  }
  assert.ok(page, 'Native Studio document loaded');
  if (!windows) {
    assert.equal(await page.evaluate(() => typeof window.tracecodeDesktop?.chooseFolder), 'function');
    assert.equal(await page.evaluate(() => typeof window.require), 'undefined');
  }
  await page.bringToFront();
  page.setDefaultTimeout(20000);
  await page.setViewportSize({ width: 1280, height: 880 });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.stack || e.message));
  const shot = async (name) => {
    if (shots)
      await page.locator('#coding').screenshot({ path: path.join(shots, name + '.png'), scale: 'css' });
  };
  // Installed editions open Setup in a new user profile. Exercise the same exit
  // and re-entry as a user before continuing the established project journey.
  const setup = page.locator('#setup-dialog');
  if (await setup.count()) {
    const setupButton = page.locator('#open-setup');
    await setupButton.waitFor();
    if (await setup.isVisible()) {
      await setup.locator('li').first().waitFor();
      assert.equal(await setup.locator('li').count(), 3);
      if (shots) await setup.screenshot({ path: path.join(shots, 'desktop-setup.png'), scale: 'css' });
      await setup.getByRole('button', { name: 'Close setup' }).click();
      await setupButton.focus();
      await page.keyboard.press('Enter');
      await setup.waitFor();
      await page.keyboard.press('Escape');
      await setup.waitFor({ state: 'hidden' });
    }
  }
  const click = async (name) => deskClick(page, name);
  async function qualify() {
    await click('Assistants');
    await page.getByRole('heading', { name: 'Connect a coding assistant' }).waitFor();
    await page
      .getByText(/Installed ·|Signed in ·|Ready to sign in ·|Client not found/)
      .first()
      .waitFor();
    assert.equal(await page.locator('#start-task').isVisible(), false);
    await click('Back to open project');
    await page.getByRole('button', { name: /Orbital survey/ }).click();
    const frame = page.frameLocator('#application-frame');
    await frame.getByRole('button', { name: 'Advance orbit' }).waitFor();
    assert.equal(
      await frame.locator('html').evaluate(() => typeof window.tracecodeDesktop),
      'undefined',
    );
    await click('Choose items');
    await page.locator('.pick-tray[data-ready=true]').waitFor();
    await frame.getByRole('button', { name: 'Advance orbit' }).click();
    await click('Use 1 item');
    await openDetails(page);
    await page.getByRole('heading', { name: 'Source ranges' }).waitFor();
    assert.match(await page.locator('#selection-title').innerText(), /Advance orbit/);
    assert.match(await page.locator('#selection-metrics').innerText(), /Component source/);
    assert.ok(
      !(await frame.locator('#reading').innerText()).includes('30°'),
      'Picking did not advance the game',
    );
    await closeDetails(page);
    await page.locator('#clear-context').click();
    await openProjectView(page, 'work');
    await frame.getByRole('button', { name: 'Advance orbit' }).click();
    await page.getByRole('button', { name: 'Work on this interaction' }).waitFor();
    await click('Choose items');
    await page.locator('.pick-tray[data-ready=true]').waitFor();
    await frame.getByRole('button', { name: 'Advance orbit' }).focus();
    await frame.getByRole('button', { name: 'Advance orbit' }).press('Enter');
    await click('Use 1 item');
    await openDetails(page);
    await page.getByRole('heading', { name: 'Source ranges' }).waitFor();
    assert.match(await page.locator('#selection-metrics').innerText(), /Prior interaction included/);
    assert.match(await frame.locator('#reading').innerText(), /30°/);
    assert.ok((await page.locator('#packet-body').innerText()).includes('game.js'));
    await page.locator('summary').filter({ hasText: 'Read the inline packet' }).click();
    assert.match(await page.locator('.packet-details pre').innerText(), /draw|advanceOrbit/);
    await closeDetails(page);
    await page
      .getByLabel('Message', { exact: true })
      .fill('Explain how advancing the orbit changes the bearing.');
    await accessibility(page, 'Desktop coding desk');
    await click('Preview request');
    await page.locator('#request-preview').waitFor();
    assert.match(await page.locator('#request-text').innerText(), /Explain how advancing the orbit/);
    await click('Close preview');
    await shot('desktop-coding-desk');
    await page.locator('.range-row button').filter({ hasText: 'game.js' }).first().click();
    const area = page.getByLabel('Working source');
    await area.waitFor();
    const initial = await area.inputValue(),
      work = path.join(state, 'Examples', 'orbit', 'game.js');
    assert.match(initial, /function advanceOrbit/);
    await area.fill(initial + '\n// Desktop editing check — café\n');
    await area.press(process.platform === 'darwin' ? 'Meta+s' : 'Control+s');
    await page.getByText(/Saved to the working folder/).waitFor();
    assert.match(await readFile(work, 'utf8'), /Desktop editing check — café/);
    await click('Compare');
    await page.locator('#file-diff').waitFor();
    assert.match(await page.locator('#file-diff').innerText(), /\+\/\/ Desktop editing check/);
    await area.fill(initial + '\n// retained unsaved draft\n');
    await writeFile(work, initial.replace('Math.PI / 6', 'Math.PI / 3') + '\n// other edit\n');
    await click('Save');
    await page.getByText(/draft is still open/).waitFor();
    assert.match(await area.inputValue(), /retained unsaved draft/);
    await openProjectView(page, 'changes');
    await page.getByText('Inspect current working files', { exact: true }).click();
    await page.getByRole('button', { name: 'Try feature again' }).waitFor();
    await page.locator('.diff-sheet').waitFor();
    assert.match(await page.locator('.diff-sheet').innerText(), /Math\.PI \/ 3/);
    await accessibility(page, 'Working changes');
    if (shots)
      await page.locator('#changes').screenshot({ path: path.join(shots, 'desktop-changes.png') });
    page.once('dialog', (dialog) => dialog.accept());
    await click('Try feature again');
    await page.getByRole('region', { name: 'Feature check' }).waitFor();
    await frame.getByRole('button', { name: 'Advance orbit' }).click();
    await frame.getByText('Bearing 60°').waitFor();
    await page.locator('.check-table').waitFor();
    assert.match(await page.locator('#check-note').innerText(), /Operations reporting errors/);
    await click('Change folder');
    await page.getByRole('button', { name: /Warehouse schema/ }).click();
    await page.getByRole('button', { name: 'parcels, 4 columns', exact: true }).click();
    if (shots) await inspectWarehouse(page, shots, false);
    await click('Use table in task');
    await openDetails(page);
    await page.getByRole('heading', { name: 'Source ranges' }).waitFor();
    assert.match(await page.locator('#packet-body').innerText(), /schema.sql/);
    await closeDetails(page);
    await page.locator('#send-settings').click();
    await page.locator('#call-model').waitFor();
    assert.equal(
      await page.locator('#context-budget,#source-scope,#delivery,#task-approach,#call-mode').count(),
      0,
    );
    await page.locator('#chat-close-options').click();
    await page.getByLabel('Message', { exact: true }).fill('Describe the selected table.');
    await click('Choose a table');
    await page.getByRole('button', { name: /^customers, \d+ columns?/i }).click();
    await click('Add table to request');
    assert.equal(await page.locator('#chosen-items li').count(), 2);
    assert.equal(await page.locator('#task').inputValue(), 'Describe the selected table.');
    await click('Remove customers');
    await shot('desktop-relation');
    await page.setViewportSize({ width: 640, height: 800 });
    assert.ok(
      await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1),
      'Coding desk fits the narrow window',
    );
    await page.setViewportSize({ width: 1280, height: 880 });
    if (process.env.TRACECODE_DESKTOP_TEST_CLIENTS === '1') {
      for (const id of ['codex', 'claude']) {
        await chooseAssistant(page, id);
        await page.locator('#task').fill('Explain the selected table.');
        await click('Send');
        await page.locator('.chat-assistant .chat-prose').last().waitFor({ timeout: 90000 });
        assert.equal(await page.locator('#terminal-host').isVisible(), false);
      }
    }
    if (process.env.TRACECODE_DESKTOP_ENGINE === '1') {
      await click('Change folder');
      await page.getByRole('button', { name: /Parcel counter/ }).click();
      await frame.getByRole('button', { name: 'Reserve parcel' }).click({ timeout: 240000 });
      await frame.getByText('Parcel 001 reserved').waitFor();
      await page.getByText('Entered reserveParcel', { exact: true }).waitFor();
      await click('Choose items');
      await page.locator('.pick-tray[data-ready=true]').waitFor();
      await frame.getByRole('button', { name: 'Reserve parcel' }).click();
      await click('Use 1 item');
      await openDetails(page);
      await page.getByRole('heading', { name: 'Source ranges' }).waitFor();
      assert.match(await page.locator('#selection-metrics').innerText(), /Prior interaction included/);
      const result = await page.locator('#packet-body').innerText();
      assert.match(result, /client\.ts/);
      assert.match(result, /server\.ts/);
      await page.locator('.packet-details summary').click();
      assert.match(await page.locator('.packet-details pre').innerText(), /INSERT SQLite/);
      await page.locator('.packet-details summary').click();
      if (shots) {
        await page.setViewportSize({ width: 1440, height: 900 });
        await closeDetails(page);
        await page
          .locator('#task')
          .fill(
            'Check how the backend saves a parcel reservation to SQLite. Handle a failed insert without showing a success message.',
          );
        await openDetails(page);
        await page
          .locator('#brief-evidence')
          .getByText('Recorded execution', { exact: true })
          .waitFor();
        await page.locator('#brief-evidence').getByText('Reported layers', { exact: true }).waitFor();
        await click('Preview request');
        await page.locator('#request-preview').waitFor();
        assert.match(await page.locator('#request-text').innerText(), /INSERT SQLite/);
        await click('Close preview');
        await page.evaluate(() => window.scrollTo(0, 0));
        await page.screenshot({ path: path.join(shots, 'desktop-full-stack.png'), scale: 'css' });
        await closeDetails(page);
        await page.locator('#clear-context').click();
        await page.locator('#task').fill('Why is Reserve parcel slow when saving to the database?');
        await openDetails(page);
        await page.waitForFunction(() =>
          document.querySelector('#intent-detail').textContent.includes('Matched your request'),
        );
        await click('Preview request');
        await page.waitForFunction(() =>
          document.querySelector('#request-text').textContent.includes('Matched recording'),
        );
        assert.match(await page.locator('#request-text').innerText(), /INSERT SQLite/);
        await click('Close preview');
      }
      await openProjectView(page, 'work');
      await frame.getByText('Parcel 001 reserved').waitFor();
    }
  }
  if (process.env.TRACECODE_STUDIO_FIRST_LOOK) {
    await (
      await import('./studio-first-look.js')
    ).firstLookJourney(page, state, shots, process.env.TRACECODE_STUDIO_FIRST_LOOK === 'before');
  } else if (process.env.TRACECODE_DESKTOP_IMAGE_ENTRIES === '1') {
    await (await import('./image-entry-desktop.js')).imageEntryDesktopJourney(page, state, click);
  } else if (process.env.TRACECODE_RECORDINGS_JOURNEY) {
    await (
      await import('./recording-library-journey.js')
    ).recordingLibraryJourney(
      page,
      state,
      shots,
      process.env.TRACECODE_RECORDINGS_JOURNEY === 'before',
    );
  } else if (process.env.TRACECODE_COLLECTION_JOURNEY) {
    await (
      await import('./collection-journey.js')
    ).collectionJourney(
      page,
      state,
      shots,
      process.env.TRACECODE_COLLECTION_JOURNEY === 'before',
      answerFixture,
    );
  } else if (process.env.TRACECODE_NATIVE_FOLDER && !windows) {
    await (await import('./desktop-posix-folder.js')).posixFolder(page, state, app.pid);
  } else if (process.env.TRACECODE_SOURCE_WORKSPACE) {
    await (
      await import('./source-workspace-journey.js')
    ).sourceWorkspaceJourney(page, state, shots, process.env.TRACECODE_SOURCE_WORKSPACE === 'before');
    if (answerFixture)
      for (const id of ['codex', 'claude'])
        assert.ok(
          answerFixture.seen.some((r) => r.kind === id && r.attachedFiles),
          'Expected verified files in ' + id,
        );
  } else if (process.env.TRACECODE_REASONING_JOURNEY) {
    await (await import('./reasoning-journey.js')).reasoningJourney(page, shots, state);
    for (const id of ['codex', 'claude'])
      assert.ok(answerFixture.seen.some((r) => r.provider === id && r.reasoning));
  } else if (process.env.TRACECODE_SEQUENCE_JOURNEY) {
    await (await import('./sequence-journey.js')).sequenceJourney(page, state, !!answerFixture);
    if (answerFixture)
      for (const id of ['codex', 'claude'])
        assert.ok(answerFixture.seen.some((r) => r.kind === id && r.sequence));
  } else if (process.env.TRACECODE_REFACTOR_JOURNEY) {
    await (await import('./refactor-journey.js')).refactorJourney(page, state, !!answerFixture);
    if (answerFixture)
      for (const id of ['codex', 'claude'])
        assert.ok(answerFixture.seen.some((r) => r.kind === id && r.chosenBooking));
  } else if (process.env.TRACECODE_CONTINUITY_JOURNEY) {
    await (await import('./continuity-journey.js')).continuityJourney(page, state, !!answerFixture);
    if (answerFixture)
      for (const id of ['codex', 'claude'])
        assert.ok(answerFixture.seen.some((r) => r.kind === id && r.currentControl));
  } else if (process.env.TRACECODE_RECENT_REQUESTS) {
    await (
      await import('./recent-requests-journey.js')
    ).recentRequestsJourney(page, state, shots, process.env.TRACECODE_RECENT_REQUESTS === 'before');
  } else if (process.env.TRACECODE_REVIEW_PAGES) {
    await (
      await import('./review-pages-journey.js')
    ).reviewPagesJourney(page, state, shots, process.env.TRACECODE_REVIEW_PAGES === 'before');
  } else if (process.env.TRACECODE_VISUAL_NAVIGATION) {
    await (
      await import('./visual-navigation-journey.js')
    ).visualNavigationJourney(page, state, shots, process.env.TRACECODE_VISUAL_NAVIGATION === 'before');
  } else if (process.env.TRACECODE_WAIT_JOURNEY) {
    await (
      await import('./reply-wait-journey.js')
    ).replyWaitJourney(page, shots, process.env.TRACECODE_WAIT_JOURNEY);
  } else if (process.env.TRACECODE_SECURITY_JOURNEY) {
    await (await import('./security-journey.js')).securityJourney(page, state, shots);
  } else if (process.env.TRACECODE_CHAT_JOURNEY) {
    await (
      await import('./chat-journey.js')
    ).chatJourney(page, state, shots, process.env.TRACECODE_CHAT_JOURNEY);
    const selected = process.env.TRACECODE_CHAT_JOURNEY;
    assert.ok(
      answerFixture.seen.some((r) => r.provider === selected && r.terminalRead),
      'Expected a local file inspection inside the assistant workflow',
    );
    if (selected === 'claude')
      assert.ok(
        answerFixture.seen.some((r) => r.provider === selected && r.protectedReport),
        'Expected protected diagnostics at the client',
      );
    assert.ok(
      answerFixture.seen.some(
        (r) => r.provider === selected && (selected === 'claude' ? r.ran : r.denied),
      ),
      'The preferred client received the actual command decision and outcome',
    );
  } else if (process.env.TRACECODE_ENGINE_EVIDENCE) {
    await (await import('./engine-journey.js')).engineJourney(page, state, shots);
  } else if (process.env.TRACECODE_VISUAL_TOOLS) {
    await (
      await import('./visual-tools-journey.js')
    ).visualToolsJourney(page, state, shots, process.env.TRACECODE_VISUAL_TOOLS === 'before');
  } else if (process.env.TRACECODE_COMPARE_LAYOUT) {
    await (await import('./comparison-layout.js')).comparisonLayout(page, state, shots);
  } else if (process.env.TRACECODE_SURFACE_JOURNEY) {
    await (await import('./surface-journey.js')).surfaceJourney(page, state, shots);
  } else if (process.env.TRACECODE_INTELLIGENCE_JOURNEY) {
    await (await import('./intelligence-journey.js')).intelligenceJourney(page, state, shots);
  } else if (process.env.TRACECODE_MIXED_SELECTION) {
    await (
      await import('./mixed-selection-journey.js')
    ).mixedSelectionJourney(
      page,
      state,
      shots,
      process.env.TRACECODE_MIXED_SELECTION === 'before',
      answerFixture,
    );
  } else if (process.env.TRACECODE_WORKFLOW_JOURNEY) {
    await (await import('./workflow-journey.js')).workflowJourney(page, state, shots);
  } else if (process.env.TRACECODE_PICK_JOURNEY) {
    await (
      await import('./selection-journey.js')
    ).selectionJourney(page, state, shots, process.env.TRACECODE_PICK_JOURNEY === 'before');
    if (answerFixture)
      assert.ok(
        answerFixture.seen.some((turn) => turn.multi),
        'Both picked items reached the official client model endpoint',
      );
  } else if (process.env.TRACECODE_VERSION_JOURNEY) {
    const { versionJourney, repeatVersionJourney } = await import('./version-journey.js');
    if (process.env.TRACECODE_VERSION_JOURNEY === 'repeat')
      await repeatVersionJourney(page, state, shots, answerFixture.releaseRepeat);
    else await versionJourney(page, state, shots);
  } else if (process.env.TRACECODE_PICKER_TEST) {
    const folder = path.join(state, "Café's project");
    await mkdir(folder);
    await writeFile(path.join(folder, 'schema.sql'), 'CREATE TABLE visits(id INTEGER);');
    const initial = path.join(state, 'Project library');
    await mkdir(initial);
    await mkdir(path.join(initial, 'Interfaces'));
    await mkdir(path.join(initial, 'Services'));
    await writeFile(path.join(initial, 'schema.sql'), 'CREATE TABLE catalog(id INTEGER);');
    await click('Enter a path');
    await page.getByLabel('Project folder', { exact: true }).fill(initial);
    await click('Open folder');
    await page.getByRole('heading', { name: 'Schema map' }).waitFor();
    await click('Change folder');
    for (const action of process.env.TRACECODE_PICKER_TEST === 'legacy'
      ? ['legacy']
      : ['cancel', 'choose', 'account']) {
      if (action === 'account') {
        await click('Change folder');
        let releaseClose;
        const closeGate = new Promise((resolve) => (releaseClose = resolve));
        await page.route(
          '**/studio-api/close',
          async (route) => {
            await closeGate;
            await route.continue();
          },
          { times: 1 },
        );
        try {
          await click('Close project');
          assert.equal(await page.locator('#accounts').isDisabled(), true);
          assert.equal(await page.locator('#pick').isDisabled(), true);
        } finally {
          releaseClose();
        }
        await page.locator('#close-project').waitFor({ state: 'hidden' });
        assert.equal(await page.evaluate(() => document.activeElement?.id), 'pick');
        await click('Assistants');
        await page.locator('#connection-panel').waitFor();
        await page.locator('#connection-open').click();
      } else await page.locator('#pick').click();
      const args = [
        '-NoProfile',
        '-ExecutionPolicy',
        'Bypass',
        '-File',
        path.join(root, 'test/desktop-folder.ps1'),
        '-AppId',
        String(app.pid),
        '-Action',
        action === 'account' ? 'choose' : action,
        '-Folder',
        folder,
      ];
      if (shots && ['legacy', 'cancel'].includes(action))
        args.push('-Capture', path.join(shots, 'folder-picker.png'));
      await new Promise((resolve, reject) =>
        execFile('powershell.exe', args, { windowsHide: true }, (error, stdout, stderr) =>
          error ? reject(new Error(stderr || error.message)) : resolve(),
        ),
      );
      if (action === 'account') {
        await page.locator('#task').waitFor();
        assert.equal(await page.locator('#project-name').innerText(), "Café's project");
      } else if (action === 'choose') {
        await page.locator('#project-name').getByText("Café's project", { exact: true }).waitFor();
        await page.getByRole('button', { name: /^visits, 1 column/ }).waitFor();
      } else
        await page.waitForFunction(
          () => !document.querySelector('#pick').disabled && !document.querySelector('#welcome').hidden,
        );
    }
    console.log('Native folder selection verified.');
  } else if (process.env.TRACECODE_ASSISTANTS) {
    await assistantJourney(page, shots, process.env.TRACECODE_ASSISTANTS === 'before', state);
    if (answerFixture) {
      assert.ok(answerFixture.seen.some((x) => x.kind === 'codex' && x.image && x.source));
      assert.ok(answerFixture.seen.some((x) => x.followUp));
      assert.ok(answerFixture.seen.some((x) => x.kind === 'claude' && !x.followUp));
      for (const provider of ['codex', 'claude']) {
        assert.ok(answerFixture.seen.some((x) => x.kind === provider && x.adviceOnly));
        assert.ok(answerFixture.seen.some((x) => x.kind === provider && x.bookingCitation));
      }
    }
  } else if (process.env.TRACECODE_JOURNEY) {
    await studioJourney(page, shots, process.env.TRACECODE_JOURNEY === 'before');
  } else if (process.env.TRACECODE_INSPECTION_ONLY) {
    await page.getByRole('button', { name: /Warehouse schema/ }).click();
    await inspectWarehouse(page, shots, process.env.TRACECODE_INSPECTION_ONLY === 'before');
  } else await qualify();
  assert.deepEqual(errors, []);
  console.log(
    process.env.TRACECODE_SOURCE_WORKSPACE ||
      process.env.TRACECODE_REASONING_JOURNEY ||
      process.env.TRACECODE_CHAT_JOURNEY ||
      process.env.TRACECODE_CONTINUITY_JOURNEY ||
      process.env.TRACECODE_REFACTOR_JOURNEY ||
      process.env.TRACECODE_SEQUENCE_JOURNEY ||
      process.env.TRACECODE_SECURITY_JOURNEY ||
      process.env.TRACECODE_ENGINE_EVIDENCE ||
      process.env.TRACECODE_VISUAL_TOOLS ||
      process.env.TRACECODE_COMPARE_LAYOUT ||
      process.env.TRACECODE_SURFACE_JOURNEY
      ? 'Desktop surface checks passed.'
      : process.env.TRACECODE_INTELLIGENCE_JOURNEY
        ? 'Desktop intelligence checks passed.'
        : process.env.TRACECODE_RECORDINGS_JOURNEY
          ? 'Native recorded workflow review passed.'
          : process.env.TRACECODE_COLLECTION_JOURNEY
            ? 'Cross-page selection journey passed.'
            : process.env.TRACECODE_MIXED_SELECTION
              ? 'Native mixed-selection journey passed.'
              : process.env.TRACECODE_WORKFLOW_JOURNEY
                ? 'Native workflow recording checks passed.'
                : process.env.TRACECODE_PICK_JOURNEY
                  ? process.env.TRACECODE_PICK_JOURNEY === 'before'
                    ? 'Previous selection frames captured.'
                    : 'Native selection, media, and runtime-details checks passed.'
                  : process.env.TRACECODE_VERSION_JOURNEY
                    ? 'Native request versions and saved-media review passed.'
                    : process.env.TRACECODE_ASSISTANTS
                      ? 'Assistant desk journey and accessibility checks passed.'
                      : process.env.TRACECODE_PICKER_TEST || process.env.TRACECODE_NATIVE_FOLDER
                        ? 'Native project picker checks passed.'
                        : process.env.TRACECODE_JOURNEY
                          ? 'Native studio journey passed from project chooser through the edited feature and schema inspection.'
                          : process.env.TRACECODE_INSPECTION_ONLY
                            ? 'Native schema, runtime and source inspection passed.'
                            : process.env.TRACECODE_RECENT_REQUESTS
                              ? 'Native recent requests journey passed.'
                              : 'Native desktop workspace: account chooser, click→source, catalog, checkout edit, concurrent save protection, refresh, and accessibility passed.',
  );
} catch (e) {
  if (process.env.TRACECODE_CHAT_JOURNEY)
    console.error(
      'Local fixture events',
      JSON.stringify(
        answerFixture?.seen.map((r) => ({
          provider: r.provider,
          model: r.model,
          step: r.step,
          tool: r.tool,
          search: r.search,
          offered: r.offered,
          ran: r.ran,
          denied: r.denied,
        })),
      ),
    );
  if (page) {
    const shell = await page
      .evaluate(async () => {
        const response = await fetch('/studio-api/state', { signal: AbortSignal.timeout(2000) });
        const current = response.ok ? (await response.json()).project : null;
        return {
          visibility: document.visibilityState,
          focus: document.hasFocus(),
          ready: !document.querySelector('#welcome')?.inert,
          status: response.status,
          run: current?.run?.status,
          feedback: document.querySelector('#feedback')?.textContent,
        };
      })
      .catch(() => null);
    if (shell) console.error('Desktop state at failure', JSON.stringify(shell));
    console.error(
      (
        await page
          .locator('#desk-message,#feedback,#terminal-title')
          .allTextContents()
          .catch(() => [])
      ).join(' '),
    );
    await (shots && page.screenshot({ path: path.join(shots, 'desktop-test-failure.png') }));
  }
  throw e;
} finally {
  if (app?.pid && app.exitCode === null && app.signalCode === null) {
    if (!windows) app.kill('SIGTERM');
    else
      await new Promise((resolve) =>
        execFile(
          'powershell.exe',
          ['-NoProfile', '-Command', '(Get-Process -Id ' + app.pid + ').CloseMainWindow()'],
          { windowsHide: true },
          () => resolve(),
        ),
      );
    for (let i = 0; i < 100 && app.exitCode === null && app.signalCode === null; i++) await pause(150);
    if (app.exitCode === null && app.signalCode === null) app.kill(windows ? 'SIGTERM' : 'SIGKILL');
  }
  await browser?.close().catch(() => {});
  await answerFixture?.close();
  await rm(state, { recursive: true, force: true, maxRetries: 12, retryDelay: 180 });
}
