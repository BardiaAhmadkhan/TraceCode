import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { stripTypeScriptTypes } from 'node:module';
import { DatabaseSync } from 'node:sqlite';

const db = new DatabaseSync(':memory:');
db.exec('CREATE TABLE parcels(id INTEGER PRIMARY KEY, status TEXT NOT NULL)');
function reserveParcel(): number {
  const result = db.prepare('INSERT INTO parcels(status) VALUES (?)').run('reserved');
  return Number(result.lastInsertRowid);
}
createServer(async function handleRequest(req, res) {
  if (req.method === 'POST' && req.url === '/api/parcels') {
    const id = reserveParcel();
    res.writeHead(201, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ id }));
    return;
  }
  if (req.url === '/client.js') {
    res.writeHead(200, { 'content-type': 'text/javascript' });
    res.end(stripTypeScriptTypes(await readFile('client.ts', 'utf8')));
    return;
  }
  if (req.url !== '/') {
    res.writeHead(404);
    res.end();
    return;
  }
  res.writeHead(200, { 'content-type': 'text/html' });
  res.end(await readFile('index.html'));
}).listen(Number(process.env.PORT ?? 3000), '127.0.0.1');
