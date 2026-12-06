import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { pageAddress } from '../lib/studio/page-address.js';
import { conventionRoute, projectPages } from '../lib/studio/project-pages.js';

test('navigation exposes only local page addresses and view parameters', () => {
  for (const s of ['/', '/projects/14', '/about#team', '/?view=orders', '/#/welcome/next', '/café'])
    assert(pageAddress(s), s);
  for (const s of [
    '//example.test',
    'https://example.test/a',
    '/a\\b',
    '/../private',
    '/.tracecode/spans',
    '/assets/../x',
    '/a/%2f%2fb',
    '/x?token=sample-secret',
    '/#access_token=private',
    '/api/profile',
    '/account?email=user@example.org',
    '/callback?code=abc',
    '/reset-password/123456',
  ])
    assert.equal(pageAddress(s), null, s);
});
test('file-router evidence distinguishes pages, route groups, dynamic records, API handlers and private folders', () => {
  const d = new Set(['next', 'nuxt', '@sveltejs/kit']);
  const cases = [
    ['src/app/(public)/about/page.tsx', '/about'],
    ['app/page.jsx', '/'],
    ['pages/teams/[team]/index.tsx', '/teams/[team]'],
    ['src/routes/(work)/setup/start/+page.svelte', '/setup/start'],
    ['app/pages/index.vue', '/'],
  ];
  for (const [file, url] of cases) assert.equal(conventionRoute(file, d)?.path, url);
  for (const f of [
    'app/users/route.ts',
    'src/app/@panel/reports/page.tsx',
    'src/app/(.)photo/page.tsx',
    'pages/api/events.ts',
    'pages/_app.tsx',
    'src/routes/+server.ts',
    'app/foopage.tsx',
  ])
    assert.equal(conventionRoute(f, d), null, f);
  assert.equal(conventionRoute('app/page.tsx', new Set()), null);
  assert.equal(conventionRoute('pages/teams/[team].tsx', d).pattern, true);
});
test('page definitions stay inside their selected app and never publish server templates as browser URLs', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'tracecode-pages-unit-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const t1 = { id: 'site', entry: 'site/index.html', dir: 'site', adapter: 'static' },
    other = { id: 'other', entry: 'site/second/index.html', dir: 'site/second', adapter: 'static' };
  const files = new Map(
    [
      'site/index.html',
      'site/extra.html',
      'site/second/index.html',
      'site/views/private.html',
      'site/reports/index.htm',
      'site/reports/index.html',
      'elsewhere/index.html',
    ].map((name) => [name, { size: 0 }]),
  );
  const project = { targets: [t1, other], launchChoices: ['site', 'other'], snapshot: { root, files } };
  const rows = await projectPages(project, { target: t1 });
  assert.deepEqual(rows.map((s) => s.path).sort(), [
    '/',
    '/extra.html',
    '/reports/',
    '/reports/index.htm',
  ]);
  await writeFile(path.join(root, 'package.json'), JSON.stringify({ dependencies: { next: '1' } }));
  const run = { target: { dir: '', adapter: 'oci' } };
  const runtime = {
    snapshot: {
      root,
      files: new Map([
        ['package.json', { size: 80 }],
        ['src/app/settings/page.tsx', { size: 0 }],
        ['templates/private.html', { size: 0 }],
      ]),
    },
  };
  assert.deepEqual(
    (await projectPages(runtime, run)).map((r) => r.path),
    ['/settings'],
  );
});

test('router registrations follow imported tables, nested routes and route groups without probing them', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'tracecode-page-routes-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const sources = {
    'package.json': JSON.stringify({
      dependencies: { 'react-router-dom': 'x', '@angular/router': 'x', 'vue-router': 'x' },
    }),
    'src/router.ts':
      "import {createBrowserRouter as router} from 'react-router-dom';import {table} from './screens';export const main=router(table,{basename:'/desk'});",
    'src/screens.ts':
      "export const table=[{path:'teams',children:[{path:':team/billing',element: Billing},{path:'help',Component:Help}]},{path:computed,element:Elsewhere}];",
    'src/more.tsx':
      "import {HashRouter,Routes,Route} from 'react-router-dom';const routes=<HashRouter><Routes><Route path='board'><Route path='archived' element={<Archives/>}/></Route></Routes></HashRouter>;",
    'src/index.ts':
      "import {createRouter,createWebHistory} from 'vue-router';createRouter({history:createWebHistory(),routes:[{path:'/welcome',component:Welcome}]});",
    'src/app.ts':
      "import {provideRouter} from '@angular/router';provideRouter([{path:'onboarding',loadComponent:loadUI},{path:'leave',redirectTo:'other'}]);",
    'src/unrelated.ts': "const routes=[{path:'/internal-api',component:Unused}];",
    'other/package.json': '{}',
    'other/routes.ts':
      "import {useRoutes} from 'react-router-dom';useRoutes([{path:'/unrelated',Component:Other}]);",
  };
  const { mkdir } = await import('node:fs/promises');
  const files = new Map();
  for (const [f, src] of Object.entries(sources)) {
    await mkdir(path.dirname(path.join(root, f)), { recursive: true });
    await writeFile(path.join(root, f), src);
    files.set(f, { size: Buffer.byteLength(src) });
  }
  const rows = await projectPages(
    { snapshot: { root, files } },
    { target: { adapter: 'oci', dir: '' } },
  );
  assert.deepEqual(rows.map((x) => x.path).sort(), [
    '/#/board/archived',
    '/desk/teams/:team/billing',
    '/desk/teams/help',
    '/onboarding',
    '/welcome',
  ]);
  assert.equal(rows.find((x) => x.pattern)?.file, 'src/screens.ts');
});
test('local sitemaps work across runtime languages and stay within one site', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'tracecode-page-map-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const sources = {
    'sitemap.xml':
      '<sitemapindex><sitemap><loc>https://example.org/pages.xml</loc></sitemap></sitemapindex>',
    'pages.xml':
      '<urlset><url><loc>https://example.org/apply</loc></url><url><loc>https://example.org/done?token=private</loc></url><url><loc>https://other.invalid/wrong</loc></url></urlset>',
  };
  const files = new Map();
  for (const [name, src] of Object.entries(sources)) {
    await writeFile(path.join(root, name), src);
    files.set(name, { size: Buffer.byteLength(src) });
  }
  const rows = await projectPages(
    { snapshot: { root, files } },
    { target: { adapter: 'oci', dir: '' } },
  );
  assert.deepEqual(
    rows.map((x) => x.path),
    ['/apply'],
  );
});
test('only the project or an explicitly matched private service can receive a document redirect', async () => {
  const { previewRedirect } = await import('../lib/studio/preview-redirect.js');
  const current = new URL('http://p-example.localhost:8900/login'),
    session = { target: { port: 3000 } };
  assert.equal(previewRedirect('/welcome', current, session), '/welcome');
  assert.equal(previewRedirect('http://localhost:3000/welcome', current, session), '/welcome');
  assert.equal(previewRedirect('http://localhost:3232/welcome', current, session), undefined);
  assert.equal(previewRedirect('https://identity.example.invalid/login', current, session), undefined);
});
test('server document routes use positive view evidence and preserve dynamic record requirements', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'tracecode-server-views-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const sources = {
    'package.json': JSON.stringify({ dependencies: { express: 'x' } }),
    'main.py':
      'from flask import Flask, render_template\napp = Flask(__name__)\n@app.route("/register")\ndef register():\n    return render_template("register.html")\n@app.get("/members/<int:id>")\ndef member(id):\n    return render_template("account.html")\n@app.route("/submit", methods=["POST"])\ndef submit():\n    return render_template("done.html")\n@app.get("/service")\ndef data():\n    return {"key":"value"}\n',
    'desk.js':
      "import express from 'express';const app=express();function render(req,res){res.render('onboarding');}app.get('/introduction',render);app.get('/status',(req,res)=>res.json({ready:true}));",
    'routes/web.php': "<?php\nRoute::view('/welcome', 'welcome');",
    'Pages/Invites/Index.cshtml': '@page "{invite:int}"\n<h1>Invitation</h1>',
    'Views/private.cshtml': '@model Staff\n<h1>Staff area</h1>',
    'notes/private.html': '<h1>Not a served view</h1>',
  };
  const { mkdir } = await import('node:fs/promises');
  const files = new Map();
  for (const [f, src] of Object.entries(sources)) {
    await mkdir(path.dirname(path.join(root, f)), { recursive: true });
    await writeFile(path.join(root, f), src);
    files.set(f, { size: Buffer.byteLength(src) });
  }
  const result = await projectPages(
    { snapshot: { root, files } },
    { target: { adapter: 'oci', dir: '' } },
  );
  assert.deepEqual(result.map((r) => r.path).sort(), [
    '/Invites/{invite:int}',
    '/introduction',
    '/members/<int:id>',
    '/register',
    '/welcome',
  ]);
  assert(result.find((r) => r.path === '/members/<int:id>').pattern);
  assert.equal(result.find((r) => r.path === '/introduction').file, 'desk.js');
});
