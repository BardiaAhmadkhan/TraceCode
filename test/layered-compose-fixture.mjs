const image = 'node:24.12.0-bookworm-slim';
export const serviceOrder = ['gateway', 'dispatch', 'desk', 'catalog', 'auditor'];
const host = '0.0.0.0';
const traceSource = [
  'const roles=' + JSON.stringify(serviceOrder) + ';',
  'const own=process.env.ROLE,stamp=String(BigInt(Date.now())*1000000n);',
  "async function observed(again=false){const resp=await fetch(process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({resourceSpans:[{resource:{attributes:[{key:'service.name',value:{stringValue:'fixture.'+own}}]},scopeSpans:[{spans:[{traceId:String(roles.indexOf(own)+1+(again?100:0)).padStart(32,'0'),spanId:'0000000000000011',name:(again?'Reconnected ':'Ready ')+own,kind:1,startTimeUnixNano:stamp,endTimeUnixNano:String(BigInt(stamp)+2000n)}]}]}]})});if(!resp.ok)throw Error('trace '+resp.status);}",
].join('\n');
const page =
  '<!doctype html><html lang="en"><meta charset="utf-8"><title>Harbour departures</title><h1>Harbour departures</h1><label>Dispatch note <input></label><button>Check departure</button><output></output><script>document.querySelector("button").onclick=async()=>{const r=await(await fetch("/departure")).json();document.querySelector("output").textContent=[r.edition,r.departure,r.desk].join(" · ");};</script></html>';
const code = [
  traceSource,
  "import {createServer} from 'node:http';import {lookup} from 'node:dns/promises';",
  "const service=createServer(async(req,res)=>{try{ if(req.url==='/trace'){await observed(true);res.end('recorded');return;}",
  "if(own==='gateway' && req.url==='/'){res.setHeader('content-type','text/html; charset=utf-8');res.end(" +
    JSON.stringify(page) +
    ');return;}',
  "if(own==='gateway' && req.url==='/departure'){const [next,desk]=await Promise.all([fetch('http://dispatch:8121/next').then(r=>r.text()),fetch('http://register:8122/name').then(r=>r.text())]);res.setHeader('content-type','application/json');res.end(JSON.stringify({edition:process.env.EDITION,departure:next,desk}));return;}",
  "if(own==='gateway' && req.url==='/visibility'){const names=['dispatch','register','catalog','auditor'];const visible=await Promise.all(names.map(async name=>{try{await lookup(name);return name;}catch{return null;}}));res.setHeader('content-type','application/json');res.end(JSON.stringify(visible.filter(Boolean)));return;}",
  "if(own==='dispatch'&&req.url==='/next'){res.end(await(await fetch('http://catalog:8122/name')).text());return;}",
  "res.end(own==='catalog'?'Bay 4':own==='desk'?'North desk':own);",
  '}catch(e){res.statusCode=503;res.end(e.message);}});',
  'service.listen(Number(process.env.PORT),' +
    JSON.stringify(host) +
    ',()=>observed().catch(e=>console.error(e.message)));',
].join('\n');
function service(name, port, networks, extra = []) {
  return [
    '  ' + name + ':',
    '    image: ' + image,
    '    command: ["node","/srv/run.mjs"]',
    '    environment: {ROLE: ' + name + ', PORT: "' + port + '"}',
    '    volumes: ["./code:/srv:ro"]',
    '    networks: ' + networks,
    ...extra,
  ].join('\n');
}
export function layeredFiles() {
  return {
    'compose.yaml': [
      'include:',
      '  - path: [./modules/core/services.yml, ./modules/core/desk.yml]',
      '  - ./modules/audit/compose.yaml',
      'services:',
      service('gateway', 8120, '[edge]', [
        '    depends_on: [dispatch, desk]',
        '    ports: ["17120:8120"]',
      ]),
      'networks: {edge: {internal: true}}',
      '',
    ].join('\n'),
    'compose.override.yml': 'services:\n  gateway:\n    environment: {EDITION: Local timetable}\n',
    'modules/core/services.yml': [
      'services:',
      service('dispatch', 8121, '[edge, storage, metrics]', ['    depends_on: [catalog]']),
      service('catalog', 8122, '{storage: {aliases: [register]}}'),
      'networks: {storage: {internal: true}, metrics: {internal: true}}',
      '',
    ].join('\n'),
    'modules/core/desk.yml': [
      'services:',
      service('desk', 8122, '{edge: {aliases: [register]}}'),
      '',
    ].join('\n'),
    'modules/audit/compose.yaml': [
      'services:',
      service('auditor', 8123, '[archive]'),
      'networks: {archive: {internal: true}}',
      '',
    ].join('\n'),
    'code/run.mjs': code,
    'modules/core/code/run.mjs': code,
    'modules/audit/code/run.mjs': code,
  };
}

export function surfaceFiles(shared = false) {
  const files = {};
  const definitions = [],
    networks = new Set();
  for (const [i, name] of ['bookings', 'arrivals'].entries()) {
    const network = shared ? 'operations' : name;
    networks.add(network);
    const worker = name + '-records';
    definitions.push(
      '  ' + name + ':',
      '    image: ' + image,
      '    networks: [' + network + ']',
      '    depends_on: [' + worker + ']',
      '    command: [node,/site/app.mjs]',
      '    volumes: ["./' + name + ':/site:ro"]',
      '    ports: [{target: 8130, published: "' + (18130 + i) + '", app_protocol: http}]',
      '  ' + worker + ':',
      '    image: ' + image,
      '    networks: [' + network + ']',
      '    command: [node,"-e","setInterval(()=>{},60000)"]',
    );
    files[name + '/app.mjs'] =
      "import {createServer} from 'node:http';createServer((q,r)=>{r.setHeader('content-type','text/html; charset=utf-8');r.end('<title>" +
      name +
      '</title><h1>' +
      name +
      " desk</h1>');}).listen(8130,'0.0.0.0');";
  }
  files['compose.yaml'] = [
    'services:',
    ...definitions,
    'networks:',
    ...[...networks].map((n) => '  ' + n + ': {}'),
  ].join('\n');
  return files;
}

export function overrideFiles() {
  const ui = (label) =>
    "import {createServer} from 'node:http';createServer((q,r)=>{r.setHeader('content-type','text/html; charset=utf-8');r.end('<h1>" +
    label +
    " '+process.env.EDITION+'</h1>');}).listen(8140,'0.0.0.0');";
  return {
    'compose.yaml':
      'services:\n  web: {image: "' +
      image +
      '", ports: ["18140:8140"], volumes: ["./production:/site:ro"], command: [node,/site/base.mjs], environment: {EDITION: edition}}\n',
    'compose.override.yaml':
      'services:\n  web: {volumes: ["./developer:/site:ro"], working_dir: /site, command: [node,local.mjs], environment: {EDITION: timetable}}\n',
    'production/base.mjs': ui('Base'),
    'developer/local.mjs': ui('Local'),
  };
}
