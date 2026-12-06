import { call } from '../lib/studio/engine.js';
import { stat } from 'node:fs/promises';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm, readFile, cp } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { Studio } from '../lib/studio/manager.js';
const scratch = await mkdtemp(path.join(os.tmpdir(), 'tracecode-runtime-cases-')),
  project = fileURLToPath(new URL('../', import.meta.url));
const docker =
  'FROM node:24.12.0-bookworm-slim\nWORKDIR /app\nCOPY . .\nEXPOSE 3000\nCMD ["node","server.mjs"]\n';
const cases = {
  listener: {
    'package.json': JSON.stringify({
      name: 'runtime-listener',
      scripts: { start: 'node src/gateway.mjs' },
    }),
    '.nvmrc': '24.12.0',
    'src/gateway.mjs':
      "import {createServer} from 'node:http';createServer((req,res)=>res.end('Dynamic listener launch verified')).listen(0,'127.0.0.1');",
  },
  vite: {},
  flaskWorkflow: {
    'app.py':
      "from flask import Flask\nimport sqlite3\napp=Flask(__name__)\n@app.get('/')\ndef home():\n    with sqlite3.connect(':memory:') as db:\n        return str(db.execute('select 42').fetchone()[0])\n",
    'requirements.txt': 'Flask>=3,<4\n',
  },
  fastapiWorkflow: {
    'main.py':
      "from fastapi import FastAPI\nimport sqlite3\napp=FastAPI()\n@app.get('/')\ndef home():\n    with sqlite3.connect(':memory:') as db:\n        return db.execute('select 42').fetchone()[0]\n",
    'requirements.txt': 'fastapi\nuvicorn\n',
  },
  bareNode: {
    'server.mjs':
      "import http from 'node:http';http.createServer((q,r)=>r.end('Node launch verified')).listen(0,'127.0.0.1');",
  },
  ruby: { 'main.rb': "puts 'Ruby launch verified'" },
  php: {
    '.php-version': '8.3',
    'composer.json': JSON.stringify({ require: { php: '^8.2' } }),
    'public/index.php': "<?php echo 'PHP launch verified';",
  },
  godot: {
    'project.godot':
      'config_version=5\n[application]\nconfig/name="Studio Godot probe"\nconfig/features=PackedStringArray("4.3", "GL Compatibility")\nrun/main_scene="res://main.tscn"\n[rendering]\nrenderer/rendering_method="gl_compatibility"\n',
    'main.tscn':
      '[gd_scene load_steps=2 format=3]\n[ext_resource type="Script" path="res://screen.gd" id="1"]\n[node name="Screen" type="Node2D"]\nscript = ExtResource("1")\n',
    'screen.gd':
      'extends Node2D\nvar pressed = false\nfunc _input(event):\n if event is InputEventMouseButton and event.pressed:\n  pressed = true\n  queue_redraw()\nfunc _draw():\n draw_rect(Rect2(0,0,960,540),Color.CORAL if pressed else Color.DARK_GREEN)\n',
  },
  python: {
    'main.py': 'print("Python launch verified",flush=True)\n',
    '.python-version': '3.12.12',
    'pyproject.toml':
      '[project]\nname="tc-python-probe"\nversion="1.0.0"\nrequires-python=">=3.12,<3.13"\n',
  },
  go: {
    'go.mod': 'module example.local/probe\n\ngo 1.23.0\n',
    'main.go': 'package main\nimport "fmt"\nfunc main(){fmt.Println("Go launch verified")}\n',
  },
  rust: {
    'Cargo.toml': '[package]\nname="probe"\nversion="0.1.0"\nedition="2021"\nrust-version="1.85"\n',
    'src/main.rs': 'fn main(){println!("Rust launch verified");}\n',
  },
  java: {
    'Main.java':
      'public class Main {public static void main(String[] args){System.out.println("Java launch verified");}}\n',
    '.java-version': '21',
  },
  maven: {
    'pom.xml':
      '<project><modelVersion>4.0.0</modelVersion><groupId>studio</groupId><artifactId>sample</artifactId><version>1.0</version><properties><maven.compiler.release>17</maven.compiler.release></properties></project>',
    'src/main/java/studio/Launch.java':
      'package studio; public class Launch { public static void main(String[] args) { System.out.println("Maven launch verified"); } }',
  },
  gradle: {
    'settings.gradle': "rootProject.name='probe'",
    'build.gradle':
      "plugins { id 'application' }\njava { toolchain { languageVersion = JavaLanguageVersion.of(17) } }\napplication { mainClass='studio.Launch' }",
    'src/main/java/studio/Launch.java':
      'package studio; public class Launch { public static void main(String[] args) { System.out.println("Gradle launch verified"); } }',
  },
  dotnet: {
    'probe.csproj':
      '<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net8.0</TargetFramework><OutputType>Exe</OutputType></PropertyGroup></Project>',
    'Program.cs': 'System.Console.WriteLine(".NET launch verified");\n',
  },
  postgres: {
    'schema.sql':
      'CREATE SCHEMA depot; CREATE TABLE depot.tenant(id SERIAL PRIMARY KEY); CREATE TABLE depot.parcel(id SERIAL PRIMARY KEY, tenant_id int REFERENCES depot.tenant(id)); INSERT INTO depot.tenant DEFAULT VALUES; INSERT INTO depot.parcel(tenant_id) VALUES(1);',
  },
  mysql: {
    'schema.sql':
      'CREATE TABLE depot(id INT AUTO_INCREMENT PRIMARY KEY); CREATE TABLE parcel(id INT PRIMARY KEY, depot_id INT, FOREIGN KEY (depot_id) REFERENCES depot(id)); INSERT INTO depot VALUES (1); INSERT INTO parcel VALUES(3,1);',
  },
  image: {
    Dockerfile: docker,
    'server.mjs':
      "import {createServer} from 'node:http';createServer((req,res)=>res.end('Dockerfile launch verified')).listen(3000,'0.0.0.0');",
  },
  compose: {
    'compose.yaml':
      'services:\n  api:\n    build: ./api\n  web:\n    build: ./web\n    depends_on: [api]\n    ports: ["8080:3000"]\n',
    'web/Dockerfile': docker,
    'api/Dockerfile': docker,
    'web/server.mjs':
      "import {createServer} from 'node:http';import {readFile} from 'node:fs/promises';createServer(async function gateway(req,res){if(req.url==='/reserve'){const result=await fetch('http://api:3000/stock');res.end(await result.text());return;}res.setHeader('content-type','text/html');res.end(await readFile('index.html'));}).listen(3000,'0.0.0.0');",
    'web/index.html':
      '<!doctype html><html><head></head><body><button id="check" onclick="fetch(\'/reserve\').then(r=>r.text()).then(s=>document.querySelector(\'output\').textContent=s)">Check stock</button><output></output></body></html>',
    'api/server.mjs':
      "import {createServer} from 'node:http';createServer(function stock(req,res){res.end('Three parcels');}).listen(3000,'0.0.0.0');",
  },
  display: {
    'CMakeLists.txt':
      'cmake_minimum_required(VERSION 3.16)\nproject(probe LANGUAGES CXX)\nfind_package(X11 REQUIRED)\nadd_executable(screen main.cpp)\ntarget_link_libraries(screen X11::X11)\n',
    'main.cpp':
      '#include <X11/Xlib.h>\nint main(){Display *d=XOpenDisplay(nullptr);if(!d)return 2;Window w=XCreateSimpleWindow(d,DefaultRootWindow(d),0,0,960,540,0,0,0x203040);XSelectInput(d,w,ExposureMask|ButtonPressMask);XMapWindow(d,w);XSync(d,False);for(;;){XEvent e;XNextEvent(d,&e);if(e.type==ButtonPress){XSetWindowBackground(d,w,0xe6ad24);XClearWindow(d,w);XSync(d,False);}}}',
  },
};
const want = process.argv.slice(2),
  selected = want.length ? want : Object.keys(cases);
async function verify(name) {
  const dir = path.join(scratch, name);
  await mkdir(dir, { recursive: true });
  if (name === 'vite') await cp(path.join(project, 'test/studio-react'), dir, { recursive: true });
  for (const [file, text] of Object.entries(cases[name])) {
    const out = path.join(dir, file);
    await mkdir(path.dirname(out), { recursive: true });
    await writeFile(out, text);
  }
  const studio = new Studio('http://127.0.0.1:4321');
  try {
    const opened = await studio.open(dir),
      r = studio.current.run;
    if (!r)
      throw new Error(
        'No executable plan ' + JSON.stringify(opened.project.targets.map((t) => [t.kind, t.blocked])),
      );
    await r.job;
    if (r.error) throw new Error(r.error + ' ' + r.output.slice(-1600));
    if (['mysql', 'postgres'].includes(name)) {
      assert.equal(r.schema.edges.length, 1);
      const t = r.schema.tables.find((t) => t.name === 'parcel');
      const rows =
        name === 'mysql'
          ? await r.db.rows({ table: t.id })
          : await r.db.request('rows', { table: t.id });
      assert.equal(rows.rows.length, 1);
      assert.ok(r.schema.layout.nodes.length === 2);
    } else if (['flaskWorkflow', 'fastapiWorkflow'].includes(name)) {
      const trace = '0'.repeat(31) + '1',
        parent = '1'.repeat(16);
      const result = await r.runner.bridge.request('GET', '/', {
        traceparent: '00-' + trace + '-' + parent + '-01',
      });
      assert.equal(result.body.toString(), '42');
      let spans = [];
      for (let i = 0; i < 60 && !spans.length; i++) {
        await delay(50);
        try {
          spans = studio.trace(opened.project.id, trace).spans;
        } catch {}
      }
      assert.ok(spans.some((s) => s.parentId === parent && s.layer === 'server'));
      assert.ok(
        spans.some((s) => s.name === 'Entered home' && s.source?.verification === 'runtime-hash'),
      );
      assert.ok(
        spans.some(
          (s) => s.layer === 'database' && s.name === 'SQLite execute' && s.source?.line === 7,
        ),
      );
      if (name === 'flaskWorkflow') {
        const p = studio.current;
        await studio.launch(p.id, r.target.id);
        await p.run.job;
        assert.ok(!p.run.error, p.run.error);
        assert.ok(p.run.security.checks.some((c) => c.subject.includes('cached Python wheels')));
        assert.equal(p.run.resolved.network, 'loopback only');
      }
    } else if (name === 'display' || name === 'godot') {
      if (name === 'godot') {
        assert.equal(r.target.scene.nodes[0].script, 'screen.gd');
        assert.match(r.resolved.version, /4\.3/);
      }
      await delay(name === 'godot' ? 3500 : 500);
      const first = await r.runner.frame();
      assert.equal(first[0], 255);
      await r.runner.control({ type: 'pointer', x: 430, y: 250 });
      await delay(650);
      const second = await r.runner.frame();
      assert.notDeepEqual(first, second);
    } else if (name === 'vite' || name === 'compose') {
      const { chromium } = await import('playwright-core');
      const browser = await chromium.launch({
        headless: true,
        executablePath:
          process.env.TRACECODE_BROWSER ??
          (process.platform === 'win32'
            ? 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'
            : undefined),
      });
      try {
        const page = await browser.newPage();
        let connected = false;
        page.on('websocket', (ws) =>
          ws.on('framereceived', (f) => {
            if (String(f.payload).includes('"connected"')) connected = true;
          }),
        );
        await page.goto(r.preview.origin);
        if (name === 'vite') {
          await page.getByText('Count 0', { exact: true }).click();
          await page.getByText('Count 1', { exact: true }).waitFor();
          let observed;
          for (let n = 0; n < 40; n++) {
            if (r.interactions.length) observed = studio.trace(studio.current.id, r.interactions[0]);
            if (observed?.spans.some((s) => s.layer === 'http' && s.httpStatus === 200) && connected)
              break;
            await delay(100);
          }
          assert.ok(connected, 'Vite HMR websocket should connect through the isolated preview');
          assert.ok(
            observed.spans.some(
              (s) =>
                s.name === 'Click span' &&
                s.source?.file === 'main.tsx' &&
                s.source?.symbol === 'Counter' &&
                s.source.verification === 'runtime-hash',
            ),
          );
          assert.ok(observed.spans.some((s) => s.layer === 'http' && s.httpStatus === 200));
        } else {
          await page.getByRole('button', { name: 'Check stock' }).click();
          await page.getByText('Three parcels').waitFor();
          let data;
          for (let n = 0; n < 40; n++) {
            if (r.interactions.length) data = studio.trace(studio.current.id, r.interactions[0]);
            if (data?.services.includes('project.api')) break;
            await delay(100);
          }
          assert.ok(data?.services.includes('project.web') && data.services.includes('project.api'));
          const backend = data.spans.find((s) => s.service === 'project.api' && s.kind === 2),
            caller = data.spans.find(
              (s) => s.service === 'project.web' && s.name === 'GET downstream request',
            );
          assert.equal(backend.parentId, caller.spanId);
          assert.ok(
            data.spans.some(
              (s) => s.source?.file === 'api/server.mjs' && s.source.verification === 'runtime-hash',
            ),
          );
        }
      } finally {
        await browser.close();
      }
    } else if (['image', 'listener', 'bareNode', 'php'].includes(name)) {
      const out = await r.runner.bridge.request('GET', '/');
      assert.match(out.body.toString(), /launch verified/);
      if (name === 'listener') assert.ok(r.resolved.port > 0 && r.resolved.port !== r.target.port);
    } else {
      for (let i = 0; i < 100 && r.status === 'running'; i++) await delay(100);
      assert.equal(r.status, 'completed', r.output.slice(-1200));
      assert.match(r.output, /launch verified/);
    }
    console.log(
      JSON.stringify({
        case: name,
        status: 'passed',
        version: r.resolved?.version ?? r.schema?.version,
        view: r.target.view,
      }),
    );
  } finally {
    const snapshot = studio.current?.snapshot;
    await studio.close();
    if (snapshot) {
      await assert.rejects(stat(snapshot.parent), { code: 'ENOENT' });
      if (snapshot.provider) {
        const args = ['--filter', 'label=org.tracecode.session=' + snapshot.lease.id];
        for (const prefix of [
          ['ps', '-aq'],
          ['network', 'ls', '-q'],
          ['volume', 'ls', '-q'],
          ['image', 'ls', '-q'],
        ])
          assert.equal(
            (await call(snapshot.provider, [...prefix, ...args])).toString().trim(),
            '',
            'Owned ' + prefix[0] + ' after ' + name,
          );
      }
      console.log(JSON.stringify({ case: name, cleanup: 'verified' }));
    }
  }
}
let failed = false;
try {
  for (const name of selected) {
    try {
      await verify(name);
    } catch (e) {
      failed = true;
      console.error(name + ' failed: ' + e.message);
    }
  }
} finally {
  await rm(scratch, { recursive: true, force: true, maxRetries: 3 });
}
if (failed) process.exitCode = 1;
