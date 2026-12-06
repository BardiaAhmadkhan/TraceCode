// Real project opening through the container planner and local HTTP bridge.
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright-core';
import { startWorkbench } from '../lib/server.js';
const root = path.resolve(import.meta.dirname, '..'),
  folder = await mkdtemp(path.join(os.tmpdir(), 'tc-registration-'));
const python = String.raw`
from http.server import BaseHTTPRequestHandler, HTTPServer
from urllib.parse import urlsplit, parse_qs
from secrets import token_urlsafe
members = {}
class Handler(BaseHTTPRequestHandler):
    def log_message(self, *_): pass
    def html(self, status, body):
        data=('<!doctype html><html lang="en"><title>Reading desk</title><body>'+body+'</body></html>').encode()
        self.send_response(status); self.send_header('Content-Type','text/html; charset=utf-8'); self.send_header('Content-Length',str(len(data))); self.end_headers(); self.wfile.write(data)
    def go(self, path, cookie=None):
        self.send_response(303); self.send_header('Location',path)
        if cookie: self.send_header('Set-Cookie','reading='+cookie+'; Path=/; HttpOnly; SameSite=Lax')
        self.end_headers()
    def member(self):
        return next((p.strip()[8:] for p in self.headers.get('Cookie','').split(';') if p.strip().startswith('reading=')),'')
    def do_GET(self):
        route=urlsplit(self.path).path
        if route=='/': return self.html(200,'<h1>Reading desk</h1><a href="/register">Create a local account</a>')
        if route=='/register': return self.html(200,'<h1>Create account</h1><form method="post"><label>Display name<input name="display" required></label><button>Create account</button></form>')
        if route=='/staff': return self.html(403,'<h1>Staff access required</h1>')
        if self.member() not in members: return self.go('/register')
        if route=='/setup': return self.html(200,'<h1>Set your reading preference</h1><form action="/complete" method="post"><button>Use standard text</button></form>')
        if not members[self.member()]: return self.go('/setup')
        if route=='/shelf': return self.html(200,'<h1>My shelf</h1><details><summary>View reading list</summary><p>First chapter</p></details><a href="/staff">Staff area</a>')
        return self.html(404,'<h1>Page unavailable</h1>')
    def do_POST(self):
        if self.headers.get('Origin')!='http://'+self.headers.get('Host',''): return self.html(403,'<h1>Origin required</h1>')
        data=parse_qs(self.rfile.read(int(self.headers.get('Content-Length',0))).decode())
        if self.path=='/register' and data.get('display'):
            session=token_urlsafe(20); members[session]=False
            return self.go('/setup',session)
        if self.path=='/complete' and self.member() in members:
            members[self.member()]=True
            return self.go('/shelf')
        return self.html(403,'<h1>Permission required</h1>')
HTTPServer(('0.0.0.0',8000),Handler).serve_forever()
`;
let browser, wb;
try {
  await writeFile(path.join(folder, 'server.py'), python);
  await writeFile(
    path.join(folder, 'Dockerfile'),
    'FROM python:3.12.12-slim-bookworm\nWORKDIR /app\nCOPY server.py /app/server.py\nEXPOSE 8000\nCMD ["python","server.py"]\n',
  );
  await writeFile(
    path.join(folder, 'README.md'),
    '# Reading desk\n\n## Development sign-in\nCreate a local test account in the application.\n',
  );
  wb = await startWorkbench({ root, db: ':memory:', port: 0, studioHome: true });
  let state = await wb.openProject(folder);
  if (state.project.needsChoice) {
    const t = state.project.targets.find((t) => t.adapter === 'image-project');
    assert(t);
    await fetch(wb.origin + '/studio-api/run', {
      method: 'POST',
      headers: { origin: wb.origin, 'content-type': 'application/json', 'x-tracecode-studio': '1' },
      body: JSON.stringify({ project: state.project.id, target: t.id }),
    });
  }
  const deadline = Date.now() + 240000;
  while (Date.now() < deadline) {
    state = await (await fetch(wb.origin + '/studio-api/state')).json();
    if (state.run?.status === 'failed') throw Error(state.run.error);
    if (state.run?.preview) break;
    await delay(400);
  }
  assert(state.run?.preview, 'The project did not open');
  browser = await chromium.launch({
    headless: true,
    executablePath: [
      process.env.TRACECODE_BROWSER,
      chromium.executablePath(),
      'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
      '/usr/bin/chromium',
    ].find((p) => p && existsSync(p)),
  });
  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  await page.goto(wb.origin + '/studio');
  await page
    .frameLocator('#application-frame')
    .getByRole('heading', { name: 'Reading desk' })
    .waitFor();
  await page.getByRole('button', { name: 'Pages', exact: true }).click();
  await page.getByRole('button', { name: 'Open project setup notes' }).waitFor();
  const open = ctx.waitForEvent('page');
  await page.getByRole('link', { name: 'Open in a separate window' }).click();
  const room = await open;
  const app = room.frameLocator('iframe');
  await app.getByRole('link', { name: 'Create a local account' }).click();
  await app.getByLabel('Display name').fill('Local reader');
  await app.getByRole('button', { name: 'Create account' }).click();
  await app.getByRole('button', { name: 'Use standard text' }).click();
  await app.getByRole('heading', { name: 'My shelf' }).waitFor();
  await room.getByRole('button', { name: 'Pages', exact: true }).click();
  await room.getByRole('button', { name: /View reading list Open/ }).click();
  await app.getByText('First chapter').waitFor();
  await app.getByRole('link', { name: 'Staff area' }).click();
  await app.getByRole('heading', { name: 'Staff access required' }).waitFor();
  console.log(
    'Sandboxed Python registration, session cookie, protected onboarding, URL-less disclosure and a genuine role denial passed.',
  );
} finally {
  await browser?.close();
  await wb?.close();
  await rm(folder, { recursive: true, force: true });
}
