import { toolWire } from './tool-wire.js';
import { ManagedSourceWire } from './source-wire.js';
import { TerminalPrivacy, terminalExcerpt } from '../security/terminal-text.js';
import { z } from 'zod';
import { createServer } from 'node:http';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { once } from 'node:events';
const file = z.string().min(1).max(1800),
  offset = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional();
const words = z.string().min(4).max(700),
  caption = z.string().max(350).optional();
const lineNumber = z.number().int().min(1);
const sourceWindows = (line) =>
  z
    .array(
      z
        .object({
          file,
          line,
          lines: z.number().int().min(1).max(60).optional(),
        })
        .strict(),
    )
    .min(1)
    .max(4)
    .optional();
export const chatTools = {
  project_context: [
    'Navigate project modules. Omit arguments to browse, pass module for its children, query for related code or file for its local imports. Ranked results include editable source. Use windows to read up to four known ranges together.',
    {
      windows: sourceWindows(lineNumber),
      questions: z.array(z.string().trim().min(1).max(240)).min(2).max(4).optional(),
      module: file.optional(),
      query: z.string().trim().min(1).max(400).optional(),
      file: file.optional(),
      offset,
    },
  ],
  count_records: [
    'Count complete records in a prepared table. All exact column filters must match in the same row. CSV and TSV use text. JSON retains scalar types. Returns counts only.',
    {
      file,
      equals: z
        .array(
          z
            .object({
              column: z.string().min(1).max(64),
              value: z.union([z.string().max(200), z.number().finite(), z.boolean(), z.null()]),
            })
            .strict(),
        )
        .max(6)
        .optional(),
    },
  ],
  list_files: [
    'List matching project paths. Continue with nextOffset.',
    { query: z.string().max(300).optional(), offset },
  ],
  search_project: [
    'Find literal occurrences. Use match with replace_match. contextFrom refers to an earlier result. Continue with nextOffset and the same query.',
    { text: z.string().min(1).max(400), path: z.string().max(500).optional(), offset },
  ],
  read_file: [
    'Read numbered project lines and their revision for edit_lines. A long line continues at the returned next line and column.',
    {
      file,
      line: z.number().int().min(1).optional(),
      lines: z.number().int().min(1).max(250).optional(),
      column: z
        .number()
        .int()
        .min(1)
        .max(2 * 1024 * 1024 + 1)
        .optional(),
    },
  ],
  replace_match: [
    'Replace one search match. Empty text deletes it. If changed ambiguously, inspect candidates. Repeating success is safe.',
    {
      match: z.string().regex(/^tc_match_[a-f0-9]{24}$/),
      text: z.string().max(65536),
      requestPermission: z.boolean().optional(),
    },
  ],
  edit_lines: [
    'Edit inclusive, fully read ranges. base is selection or a read hash. For insertion before N use N,N-1 and read both neighbors. Lines omit terminators. Empty lines array deletes.',
    {
      file,
      base: z.union([z.literal('selection'), z.string().regex(/^[a-f0-9]{64}$/)]),
      edits: z
        .array(
          z
            .object({
              first: z.number().int().min(1),
              last: z.number().int().min(0),
              lines: z.array(z.string()).max(4096),
            })
            .strict(),
        )
        .min(1)
        .max(64),
      requestPermission: z.boolean().optional(),
    },
  ],
  write_file: [
    'Create with expectedHash new, or replace an entire file at its current hash. Prefer edit_lines for focused changes.',
    {
      file,
      text: z.string().max(2 * 1024 * 1024),
      valueSource: z
        .object({ file, line: z.number().int().min(1) })
        .strict()
        .optional(),
      expectedHash: z.string().regex(/^(?:new|[a-f0-9]{64})$/),
      requestPermission: z.boolean().optional(),
    },
  ],
  inspect_tools: [
    'Check named executables in the offline runtime. Use plan:true alone for the captured launch stages, dependency evidence and observed runtime.',
    {
      names: z
        .array(z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._+-]{0,63}$/))
        .min(1)
        .max(24)
        .optional(),
      plan: z.literal(true).optional(),
      requestPermission: z.boolean().optional(),
    },
  ],
  verify_javascript: [
    'Run a small in-memory JavaScript assertion or simulated canvas/DOM check in isolated Node 24.12.0. Use require("node:fs").readFileSync("relative.js","utf8") for literal project inputs, node:assert/strict and node:vm for a simulated document. Reports real output and failures. No browser rendering, project writes, packages or network.',
    {
      code: z.string().min(1).max(8192),
      directory: file.optional(),
      requestPermission: z.boolean().optional(),
    },
  ],
  run_command: [
    'Run argv in a fresh offline project copy with staged verification files. Changes there are temporary. Link native test executables under /build and run them in the same call. Check exitCode and withheldOutputs. Use share for deliverables and explain_action for requested review.',
    {
      argv: z.array(z.string().max(8192)).min(1).max(96),
      directory: file.optional(),
      share: z.array(z.object({ file, caption }).strict()).max(8).optional(),
      explanation: z.object({ what: words, why: words, effect: words }).strict().optional(),
      requestPermission: z.boolean().optional(),
    },
  ],
  explain_action: [
    'Explain what the pending action does, why, and possible consequences. Wait for this decision.',
    { proposal: z.string().uuid(), what: words, why: words, effect: words },
  ],
  share_media: [
    'Deliver a project image, video, audio recording or document to the person in the conversation. Supply only files intentionally shared with them.',
    { file: file.optional(), url: z.string().max(2048).optional(), caption },
  ],
  tell_user: [
    'Deliver a useful message or clarification to the person. Keep routine technical work private. Finish the turn if you need a reply.',
    { message: z.string().min(1).max(8000) },
  ],
};
const schemas = new Map(
  Object.entries(chatTools).map(([k, [, shape]]) => [k, z.object(shape).strict()]),
);
// The managed client can request a full checksum. Its write tools expand
// file-bound references before validation against the original schemas.
export function managedRevisionShape(name, shape, wire = 3, suffixes = false) {
  if (wire === 4 && name === 'project_context') {
    const line = z.union([lineNumber, z.string().min(1).max(240)]);
    if (!suffixes) return { ...shape, windows: sourceWindows(line) };
    const lines = z.number().int().min(1).max(60).optional();
    return {
      ...shape,
      importers: z
        .object({
          testsOnly: z.boolean().optional(),
          cursor: z
            .string()
            .regex(/^[0-9a-f]{24}$/)
            .optional(),
        })
        .strict()
        .optional(),
      windows: z
        .array(
          z.union([
            z.object({ file, line, lines }).strict(),
            z.object({ suffix: file, line, lines }).strict(),
          ]),
        )
        .min(1)
        .max(4)
        .optional(),
    };
  }
  if (wire === 4 && name === 'replace_match') return { ...shape, match: z.string().min(17).max(33) };
  if (name === 'read_file') return { ...shape, fullHash: z.boolean().optional() };
  if (name === 'edit_lines') return { ...shape, base: z.string().min(1).max(64) };
  if (name === 'write_file') return { ...shape, expectedHash: z.string().min(1).max(64) };
  return { ...shape };
}
export async function openChatBridge(workspace, signal) {
  const key = randomBytes(32).toString('hex');
  const sourceWire = new ManagedSourceWire();
  const managedRead = z.object(managedRevisionShape('read_file', chatTools.read_file[1])).strict();
  const anchoredContext = z
    .object(
      managedRevisionShape(
        'project_context',
        chatTools.project_context[1],
        4,
        !!workspace.largeProject,
      ),
    )
    .strict();
  const server = createServer(async (req, res) => {
    const reply = (status, v) => {
      if (!res.destroyed) {
        res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
        res.end(JSON.stringify(v));
      }
    };
    try {
      const token = Buffer.from(req.headers.authorization ?? ''),
        correct = Buffer.from('Bearer ' + key);
      if (
        req.method !== 'POST' ||
        req.url !== '/' ||
        req.headers.origin ||
        req.headers.host !== '127.0.0.1:' + server.address()?.port ||
        token.length !== correct.length ||
        !timingSafeEqual(token, correct)
      )
        return reply(403, { error: 'Unavailable' });
      const chunks = [];
      let size = 0;
      for await (const part of req) {
        size += part.length;
        if (size > 3 * 1024 * 1024) return reply(413, { error: 'Action too large' });
        chunks.push(part);
      }
      signal.throwIfAborted();
      const body = JSON.parse(Buffer.concat(chunks).toString());
      const managed = body.wire === 3 || body.wire === 4;
      const schema =
        managed && body.tool === 'read_file'
          ? managedRead
          : body.wire === 4 && body.tool === 'project_context'
            ? anchoredContext
            : schemas.get(body.tool);
      if (!schema) return reply(400, { error: 'Unknown action' });
      const input = schema.safeParse(
        managed ? sourceWire.arguments(body.tool, body.args, body.wire) : body.args,
      );
      if (!input.success) return reply(400, { error: 'The tool arguments did not match its schema.' });
      const call = managed ? sourceWire.begin() : 0;
      const value = await workspace.invoke(
        body.tool,
        input.data,
        managed ? body.wire : undefined,
        body.wire === 4 && body.reviewTests === true,
      );
      if (managed || body.wire === 2) {
        const result = managed
          ? sourceWire.present(
              body.tool,
              value,
              input.data,
              call,
              body.seen,
              workspace.privacy?.revision,
              body.wire,
              body.compactEvidence === true && workspace.largeProject === true,
            )
          : { wire: toolWire(body.tool, value) };
        const metrics = (workspace.toolTraffic ??= Object.create(null));
        const row = (metrics[body.tool] ??= {
          calls: 0,
          argumentBytes: 0,
          valueBytes: 0,
          wireBytes: 0,
        });
        row.calls++;
        row.argumentBytes += Buffer.byteLength(JSON.stringify(input.data));
        row.valueBytes += Buffer.byteLength(JSON.stringify(value));
        row.wireBytes += Buffer.byteLength(result.wire);
        reply(200, result);
      } else reply(200, { value });
    } catch (e) {
      const privacy = new TerminalPrivacy();
      reply(409, {
        error: terminalExcerpt(
          (workspace.privacy?.protect?.(privacy) ?? privacy).text(String(e.message)),
          700,
        ),
      });
    }
  });
  server.requestTimeout = 30000;
  server.headersTimeout = 5000;
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return {
    url: 'http://127.0.0.1:' + server.address().port,
    key,
    close: () =>
      new Promise((r) => {
        sourceWire.clear();
        server.close(r);
        server.closeAllConnections();
      }),
  };
}
