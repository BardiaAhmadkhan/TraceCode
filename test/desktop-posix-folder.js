import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs/promises';
import path from 'node:path';

const exec = promisify(execFile),
  pause = (ms) => new Promise((r) => setTimeout(r, ms));
async function linuxDialog(action, folder, pid) {
  const x = async (args) =>
    (
      await exec('xdotool', args, { timeout: 5000, env: { ...process.env, LC_ALL: 'C.UTF-8' } })
    ).stdout.trim();
  let id;
  for (let i = 0; i < 80 && !id; i++) {
    const candidates = await x([
      'search',
      '--onlyvisible',
      '--name',
      '^Open a project in TraceCode$',
    ]).catch(() => '');
    for (const possible of candidates.split(/\s+/).filter(Boolean)) {
      if ((await x(['getwindowpid', possible]).catch(() => '')) === String(pid)) {
        id = possible;
        break;
      }
    }
    if (!id) await pause(100);
  }
  assert(id, 'Expected a native folder dialog belonging to the test application.');
  await x(['windowfocus', '--sync', id]);
  if (action === 'cancel') {
    await x(['key', 'Escape']);
    return;
  }
  await x(['key', 'ctrl+l']);
  await pause(150);
  // Complete the real folder name from disk. This also works when the virtual
  // keyboard has no key for an accented character.
  const prefix = path.join(path.dirname(folder), 'Caf');
  await x(['type', '--clearmodifiers', '--delay', '3', prefix]);
  await pause(500);
  await x(['key', 'Tab']);
  await pause(350);
  await x(['key', 'alt+o']);
  await pause(350);
  const visible = await x(['search', '--onlyvisible', '--name', '^Open a project in TraceCode$']).catch(
    () => '',
  );
  if (!visible.split(/\s+/).includes(id)) return;
  // In Chromium's GTK fallback the primary action is at the trailing bottom
  // corner and some themes provide no accelerator. Target this dialog only.
  const geometry = await x(['getwindowgeometry', '--shell', id]);
  const metric = (key) => Number(new RegExp(key + '=([0-9]+)').exec(geometry)[1]);
  await x([
    'mousemove',
    '--window',
    id,
    String(metric('WIDTH') - 50),
    String(metric('HEIGHT') - 22),
    'click',
    '1',
  ]);
}
async function macDialog(action, folder, pid) {
  const script = `on run argv
    set appPid to (item 1 of argv) as integer
    set choice to item 2 of argv
    set projectDir to item 3 of argv
    tell application "System Events"
      tell first application process whose unix id is appPid
        set frontmost to true
        repeat 60 times
          if exists sheet 1 of window 1 then exit repeat
          delay 0.15
        end repeat
        if not (exists sheet 1 of window 1) then error "Native folder sheet unavailable"
        if choice is "cancel" then
          key code 53
        else
          keystroke "g" using {command down, shift down}
          delay 0.3
          -- Set the path directly so keyboard layout cannot alter its Unicode characters.
          set folderPanel to sheet 1 of window 1
          if exists sheet 1 of folderPanel then set folderPanel to sheet 1 of folderPanel
          if exists text field 1 of folderPanel then
            tell folderPanel to set value of text field 1 to projectDir
          else
            keystroke projectDir
          end if
          key code 36
          delay 0.6
          key code 36
        end if
      end tell
    end tell
  end run`;
  await exec('/usr/bin/osascript', ['-e', script, String(pid), action, folder], { timeout: 20000 });
}
export async function posixFolder(page, state, pid) {
  const dir = path.join(state, "Café's project");
  await fs.mkdir(dir);
  await fs.writeFile(path.join(dir, 'schema.sql'), 'CREATE TABLE chosen(id INTEGER);');
  const native = process.platform === 'darwin' ? macDialog : linuxDialog;
  for (const action of ['cancel', 'choose']) {
    await page.locator('#pick').click();
    await native(action, dir, pid);
    if (action === 'cancel') {
      await page.waitForFunction(
        () => !document.querySelector('#pick').disabled && !document.querySelector('#welcome').hidden,
      );
    } else {
      await page.getByRole('heading', { name: 'Schema map' }).waitFor();
      await page.getByRole('button', { name: /^chosen, 1 column/ }).waitFor();
      assert.equal(await page.locator('#project-name').innerText(), "Café's project");
    }
  }
}
