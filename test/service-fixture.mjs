const publicPorts = [14801, 14802];
const names = ['ledger', 'calendar'];
const clientCode = [
  "import { stockOrigin as ledgerOrigin } from './settings.js';",
  "const ledgerApi = ledgerOrigin + '/v1', calendarApi='http://localhost:14802/v1';",
  "Promise.all([fetch(ledgerApi+'/bootstrap'),fetch(calendarApi+'/bootstrap')]).then(async rs=>{const rows=await Promise.all(rs.map(r=>r.json()));document.querySelector('#connected').textContent=rows.map(r=>r.service).join(' and ');});",
  "document.querySelector('button').onclick=async()=>{const [a,b]=await Promise.all([fetch(ledgerApi+'/item'),fetch(calendarApi+'/item')]);const rows=await Promise.all([a.json(),b.json()]);document.querySelector('output').textContent=rows.map(r=>r.service).join(' + ');};",
].join('\n');
const template =
  '<!doctype html><html lang="en"><title>Dispatch desk</title><h1>Dispatch desk</h1><label>Working note <input></label><button>Check both services</button><output></output><p id="connected"></p><script type="module" src="/client.js"></script></html>';
const clientFiles = {
  'client/index.html': template,
  'client/client.js': clientCode,
  'client/settings.js': "export const stockOrigin='http://127.0.0.1:'+14801;",
};
function nodeServer(name, expression, imports = '') {
  return [
    "import {createServer} from 'node:http';",
    imports,
    'const name=' + JSON.stringify(name) + ';',
    'const server=createServer(async(req,res)=>{',
    "const url=new URL(req.url,'http://service.invalid');if(url.pathname==='/v1/go'){res.writeHead(302,{Location:'receipt'});return res.end();}",
    "if(url.pathname==='/v1/finish' && req.method==='POST'){res.end('finished');setTimeout(()=>process.exit(0),100);return;}",
    "if(url.pathname==='/v1/session')res.setHeader('Set-Cookie','session='+name+'; Path=/v1; HttpOnly; Secure; SameSite=None; Partitioned');",
    "let body='';for await(const block of req)body+=block;res.setHeader('content-type','application/json');res.end(JSON.stringify({service:name,route:url.pathname,method:req.method,body,cookie:req.headers.cookie??'',operation:req.headers['idempotency-key']??null}));",
    '});server.listen(' + expression + ",'0.0.0.0');",
  ].join('\n');
}
function pythonServer() {
  return [
    'from http.server import ThreadingHTTPServer as WebServer, BaseHTTPRequestHandler',
    'import json, os, threading',
    'PORT=14802',
    'class Handler(BaseHTTPRequestHandler):',
    '    def do_HEAD(self):',
    '        self.send_response(200); self.end_headers()',
    '    def do_GET(self):',
    "        if self.path == '/v1/go':",
    "            self.send_response(302); self.send_header('Location','receipt'); self.end_headers(); return",
    "        self.send_response(200); self.send_header('Content-Type','application/json')",
    "        if self.path == '/v1/session': self.send_header('Set-Cookie','session=calendar; Path=/v1; HttpOnly; Secure; SameSite=None; Partitioned')",
    "        self.end_headers(); self.wfile.write(json.dumps({'service':'calendar','route':self.path,'method':self.command,'cookie':self.headers.get('Cookie','')}).encode())",
    '    def do_POST(self):',
    '        self.do_GET()',
    "        if self.path == '/v1/finish': threading.Timer(.15, lambda: os._exit(0)).start()",
    'def serve():',
    "    with WebServer(('127.0.0.1',PORT),Handler) as server:",
    '        server.serve_forever()',
    "if __name__=='__main__':",
    '    serve()',
    '',
  ].join('\n');
}
function composeService(name, port, index, volume) {
  return [
    '  ' + name + ':',
    '    image: node:24.12.0-bookworm-slim',
    '    ports: ["' + port + ':' + (8081 + index) + '"]',
    '    command: ["node", "/app/entry.mjs"]',
    '    volumes: ["' + volume + ':/app:ro"]',
  ].join('\n');
}
const webServer = [
  "import {createServer} from 'node:http';import {readFile} from 'node:fs/promises';",
  "createServer(async(q,r)=>{const known={'/':'index.html','/client.js':'client.js','/settings.js':'settings.js'};const name=known[q.url];if(!name){r.writeHead(404);return r.end();}r.setHeader('content-type',name.endsWith('.js')?'text/javascript':'text/html');r.end(await readFile(name));}).listen(8050,'0.0.0.0');",
].join('\n');
export function topologyFiles(layout) {
  const files = { ...clientFiles };
  if (layout === 'standalone') {
    Object.assign(files, {
      'components/red/server.mjs': nodeServer(
        'ledger',
        'PORT',
        "import {port as PORT} from '../../common/ports.mjs';",
      ),
      'components/red/.nvmrc': '24.12.0',
      'common/ports.mjs': 'export const port=14801;',
      'components/blue/main.py': pythonServer(),
      'components/blue/.python-version': '3.12.12',
    });
  } else if (layout === 'separate') {
    names.forEach((name, i) => {
      files['cluster/' + i + '/compose.yaml'] =
        'services:\n' + composeService(name, publicPorts[i], i, './code') + '\n';
      files['cluster/' + i + '/code/entry.mjs'] = nodeServer(name, String(8081 + i));
    });
  } else {
    const embedded = layout === 'integrated';
    const front = embedded
      ? ['  web:', '    build: ./client', '    ports: ["14800:8050"]'].join('\n') + '\n'
      : '';
    const root = embedded ? '' : 'cluster/';
    files[root + 'compose.yaml'] =
      'services:\n' +
      front +
      names.map((name, i) => composeService(name, publicPorts[i], i, './units/' + name)).join('\n') +
      '\n';
    for (const [i, name] of names.entries())
      files[root + 'units/' + name + '/entry.mjs'] = nodeServer(name, String(8081 + i));
    if (embedded)
      Object.assign(files, {
        'client/Dockerfile':
          'FROM node:24.12.0-bookworm-slim\nWORKDIR /app\nCOPY . .\nUSER node\nEXPOSE 8050\nCMD ["node","serve.mjs"]\n',
        'client/serve.mjs': webServer,
      });
  }
  return files;
}
export async function writeFixture(fs, path, root, files) {
  for (const [file, content] of Object.entries(files)) {
    const dest = path.join(root, file);
    await fs.mkdir(path.dirname(dest), { recursive: true });
    await fs.writeFile(dest, content);
  }
}
