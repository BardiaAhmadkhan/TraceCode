import { readFileSync } from 'node:fs';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { chatTools, managedRevisionShape } from '../lib/coding/chat-tools.js';
import pkg from '../package.json' with { type: 'json' };
const {
  url,
  key,
  readOnly,
  wire,
  allowIsolatedRun,
  allowRecordCount,
  largeProject,
  allowEditProposals,
} = JSON.parse(readFileSync(process.argv[2], 'utf8'));
if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(url) || !/^[a-f0-9]{64}$/.test(key))
  throw Error('Invalid local chat bridge.');
const server = new McpServer({ name: 'tracecode_chat', version: pkg.version });
const seen = [];
const managed = wire === 3 || wire === 4;
const managedDescriptions = {
  project_context:
    'Browse modules, query related code, or pass file for local imports. Use windows for up to four exact reads, including previously shown lines.',
  read_file:
    'Read lines and an edit base. fullHash also returns SHA-256. Continue at next.line and next.column.',
  edit_lines:
    'Edit fully read inclusive lines at base (selection or returned revision). Insert before N using N,N-1 after reading both neighbors. Empty array deletes.',
  write_file:
    'Create with expectedHash new or replace at the returned revision. Prefer edit_lines for focused changes.',
};
const lookupDescriptions = {
  ...managedDescriptions,
  list_files: 'List matching paths. Page with nextOffset.',
  share_media:
    'Share an intended local image, video, audio file or document, or an eligible public HTTPS URL.',
  tell_user: 'Send a message or clarification. End the turn if you need the person’s reply.',
  read_file:
    'Read a short file or range. Edit at base. fullHash gives SHA-256. Resume at nextLine or next.line/column.',
  project_context:
    'Browse modules or query code. Batch 1–4 windows by line number or unique 1–4-line literal. file alone replays its outline.',
  search_project:
    'Find literal occurrences. Replace using match. contextFrom reuses an earlier match. Page with the same query and nextOffset.',
  verify_javascript:
    'Isolated Node 24.12.0 assertions and simulated DOM/canvas. Use node:assert/strict, node:vm and require("node:fs").readFileSync("relative.js","utf8") for literal inputs. No browser, project writes, installs or network.',
  inspect_tools:
    'Check executable locations in the offline runtime before using a browser, renderer or language.',
  run_command:
    'Run argv in a fresh offline project copy with staged verification files. Changes are temporary. Link and run native tests under /build in one call. Check exitCode and withheldOutputs. Use share for deliverables and explain_action for review.',
};
for (const [name, [description, inputSchema]] of Object.entries(chatTools)) {
  if (name === 'count_records' && !allowRecordCount) continue;
  if (
    readOnly &&
    ((!allowEditProposals && ['edit_lines', 'replace_match', 'write_file'].includes(name)) ||
      (name === 'run_command' && !allowIsolatedRun))
  )
    continue;
  const shape = managed
    ? managedRevisionShape(name, inputSchema, wire, !!largeProject)
    : { ...inputSchema };
  if (name === 'project_context' && !largeProject) delete shape.questions;
  if (name === 'run_command' && !largeProject) delete shape.explanation;
  const guidance = largeProject
    ? {
        project_context: managed
          ? ' Batch two to four source questions with questions.' +
            (wire === 4
              ? ' Use suffix windows for short paths. Use file and importers to find static JS or Python dependents, or testsOnly for their tests. Continue partial pages with the returned cursor.'
              : '')
          : ' Use questions to resolve two to four independent source questions in one call. alreadyShown refers to identical recent text. Use windows to read it again.',
        run_command:
          ' For a literal test runner, TraceCode can explain the action and wait for one-use approval. For other commands needing approval include explanation with what, why and possible effects.',
      }[name]
    : '';
  server.registerTool(
    name,
    {
      description:
        ((managed && (wire === 4 ? lookupDescriptions : managedDescriptions)[name]) || description) +
        (guidance ?? ''),
      inputSchema: shape,
      annotations: {
        readOnlyHint: [
          'list_files',
          'project_context',
          'count_records',
          'search_project',
          'read_file',
          'inspect_tools',
          'verify_javascript',
        ].includes(name),
        openWorldHint: false,
      },
    },
    async (args) => {
      try {
        const res = await fetch(url, {
          method: 'POST',
          redirect: 'error',
          headers: { authorization: 'Bearer ' + key, 'content-type': 'application/json' },
          body: JSON.stringify({
            tool: name,
            args,
            wire,
            ...(wire === 4 && name === 'run_command' && { reviewTests: true }),
            ...(wire === 4 &&
              largeProject &&
              (name === 'search_project' || (name === 'project_context' && args.windows)) && {
                compactEvidence: true,
              }),
            ...(managed && seen.length && { seen }),
          }),
          signal: AbortSignal.timeout(730000),
        });
        const r = await res.json();
        if (!res.ok) throw Error(r.error);
        if (typeof r.wire === 'string') {
          if (managed && typeof r.receipt === 'string') {
            seen.push(r.receipt);
            if (seen.length > 4) seen.shift();
          }
          return { content: [{ type: 'text', text: r.wire }] };
        }
        if (name === 'search_project') delete r.value.coverage;
        return { content: [{ type: 'text', text: JSON.stringify(r.value) }] };
      } catch (e) {
        return {
          isError: true,
          content: [{ type: 'text', text: e.message || 'The conversation has closed.' }],
        };
      }
    },
  );
}
await server.connect(new StdioServerTransport());
