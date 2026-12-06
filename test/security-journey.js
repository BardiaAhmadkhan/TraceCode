import assert from 'node:assert/strict';
import { mkdir, writeFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { accessibility } from './workbench-design.js';

export async function securityJourney(page, state, shots) {
  const root = path.join(state, 'Timekeeper'),
    token = ['gh', 'p_', 'Ax19'.repeat(9)].join('');
  await mkdir(root);
  await writeFile(path.join(root, 'index.html'), '<button>Start timer</button>');
  await writeFile(path.join(root, 'styles.css'), 'button{color:navy}');
  await page.getByRole('button', { name: 'Enter a path', exact: true }).click();
  await page.getByLabel('Project folder', { exact: true }).fill(root);
  await page.getByRole('button', { name: 'Open folder', exact: true }).click();
  await page.locator('[data-tab="coding"]').click();
  await page.locator('#task').fill('Make the button blue.');
  await page.locator('[data-tab="work"]').click();
  await writeFile(path.join(root, 'service.ts'), 'export const config = "' + token + '";');
  const alert = page.getByRole('button', { name: '1 security finding', exact: true });
  await alert.click({ timeout: 20000 });
  const dialog = page.getByRole('dialog', { name: 'Local security checks' });
  await dialog.getByText('Service credential in source', { exact: true }).waitFor();
  assert.ok(!(await dialog.innerText()).includes(token));
  assert.match(await dialog.innerText(), /service\.ts/);
  await accessibility(page, 'Local source security review');
  if (shots) await dialog.screenshot({ path: path.join(shots, 'local-checks.png') });
  await dialog.getByRole('button', { name: 'Add to draft' }).click();
  const draft = await page.locator('#task').inputValue();
  assert.ok(draft.startsWith('Make the button blue.'));
  assert.ok(draft.includes('service.ts around line 1'));
  assert.ok(!draft.includes(token));
  assert.equal(await page.locator('.chat-turn').count(), 0);
  await rm(path.join(root, 'service.ts'));
  await alert.waitFor({ state: 'hidden', timeout: 20000 });
  await page.locator('[data-tab="work"]').click();
  await page.locator('#run-state').click();
  await page.getByRole('button', { name: 'View security report', exact: true }).click();
  await dialog.getByText('No findings in the source checked so far.').waitFor();
  await page.keyboard.press('Escape');
  await dialog.waitFor({ state: 'hidden' });
  await writeFile(
    path.join(root, 'access.ts'),
    'function record(req){\n const value=req.headers.authorization;\n console.warn(value);\n}\n',
  );
  await alert.click({ timeout: 20000 });
  await dialog.getByText('Credential value written to diagnostic output', { exact: true }).waitFor();
  await dialog.getByText('Line 3 · Credential read on line 2', { exact: true }).waitFor();
  await accessibility(page, 'Authentication source review');
  if (shots) await dialog.screenshot({ path: path.join(shots, 'auth-source.png') });
  await dialog.getByRole('button', { name: 'Add to draft' }).click();
  const authDraft = await page.locator('#task').inputValue();
  assert.ok(authDraft.startsWith(draft));
  assert.ok(authDraft.includes('Inspect the value from line 2.'));
  assert.equal(await page.locator('.chat-turn').count(), 0);
  await writeFile(path.join(root, 'access.ts'), 'function record(){ console.info("Account event"); }');
  await page.locator('[data-tab="work"]').click();
  await alert.waitFor({ state: 'hidden', timeout: 20000 });
  await page.locator('#run-state').click();
  await page.getByRole('button', { name: 'View security report', exact: true }).click();
  await dialog.getByText('No findings in the source checked so far.').waitFor();
  await page.keyboard.press('Escape');
  await dialog.waitFor({ state: 'hidden' });
  console.log(
    'Native local checks found and cleared an external edit, concealed the value, preserved the draft, and sent zero chat turns.',
  );
}
