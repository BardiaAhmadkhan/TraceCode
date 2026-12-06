import { openProjectView, deskClick, closeDetails } from './conversation-steps.js';
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { accessibility } from './workbench-design.js';

export async function surfaceJourney(page, state, shots) {
  const click = (name) => deskClick(page, name);
  async function open(folder, files) {
    const root = path.join(state, folder);
    for (const [name, value] of Object.entries(files)) {
      const f = path.join(root, name);
      await mkdir(path.dirname(f), { recursive: true });
      await writeFile(f, value);
    }
    if (await page.getByRole('button', { name: 'Change folder', exact: true }).isVisible())
      await click('Change folder');
    const input = page.getByLabel('Project folder', { exact: true });
    if (!(await input.isVisible())) await click('Enter a path');
    await input.fill(root);
    await click('Open folder');
  }
  async function packet(task, match) {
    await page.locator('#task').fill(task);
    await click('Preview request');
    await page.locator('#request-preview').waitFor();
    const text = await page.locator('#request-text').innerText();
    for (const expression of Array.isArray(match) ? match : [match]) assert.match(text, expression);
    await click('Close preview');
    await closeDetails(page);
    await openProjectView(page, 'work');
  }
  await open('Style collection', {
    'theme.css':
      ':root { --ink:#253a50; }\n@media (min-width:32rem) { .receipt { color:var(--ink); } }',
  });
  await page.getByRole('heading', { name: 'Stylesheets', exact: true }).waitFor();
  await page.getByLabel('Find a rule').fill('receipt');
  await page.getByRole('heading', { name: '.receipt', exact: true }).waitFor();
  await accessibility(page, 'Stylesheet explorer');
  await click('Work on this rule');
  await packet('Explain the responsive receipt rule.', /theme\.css:2/);
  await open('Database definitions', {
    'schema.tsql':
      'CREATE TABLE [dbo].[depot]([id] INT IDENTITY(1,1) PRIMARY KEY);\nCREATE TABLE [dbo].[parcel]([id] INT, [depot] INT REFERENCES [dbo].[depot]([id]));',
  });
  await page.getByRole('heading', { name: 'Schema declarations' }).waitFor();
  assert.equal(await page.getByRole('tab', { name: 'Sample rows' }).count(), 0);
  await accessibility(page, 'SQL Server authored schema');
  if (shots) await page.screenshot({ path: path.join(shots, 'declared-schema.png') });
  await open('Transit dashboard', {
    'public/index.php':
      '<?php $service="Transit"; ?>\n<html><head><link rel="stylesheet" href="/style.css"></head><body><main><button id="reserve">Reserve</button></main></body></html>',
    'public/style.css': '#reserve { color:#123456; }',
  });
  const frame = page.frameLocator('#application-frame'),
    target = frame.getByRole('button', { name: 'Reserve', exact: true });
  await target.waitFor({ timeout: 180000 });
  await click('Choose items');
  await page.locator('.pick-tray[data-ready=true]').waitFor();
  await target.click();
  await click('Use 1 item');
  await packet('Explain the appearance of this button.', [
    /public\/index\.php · line 2/,
    /public\/index\.php \[Matched rendered markup\]/,
    /public\/style\.css \[Matched style rule/,
  ]);
  await open('Compiler output', {
    'main.c': '#include <stdio.h>\nint main(void) { return missing_receipt_value; }',
  });
  const link = page.getByRole('button', { name: 'main.c:2', exact: true });
  await link.first().waitFor({ timeout: 180000 });
  await click('Work on this location');
  await packet('Explain the compiler error.', [
    /main\.c · line 2/,
    /main\.c \[Location reported by runtime\]/,
  ]);
  console.log(
    'Native stylesheet, SQL declaration, PHP template and C diagnostic source journeys passed.',
  );
}
