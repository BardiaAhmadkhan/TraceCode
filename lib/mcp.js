import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { queries, remoteQuery, workbenchUrl } from './queries.js';
import pkg from '../package.json' with { type: 'json' };

export async function startMcp(url) {
  const base = workbenchUrl(url);
  const server = new McpServer({ name: 'tracecode', version: pkg.version });
  for (const [name, spec] of Object.entries(queries)) {
    server.registerTool(
      name,
      {
        description: spec.description,
        inputSchema: spec.shape,
        annotations: {
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false,
        },
      },
      async (args) => {
        try {
          const data = await remoteQuery(base, name, args);
          return { content: [{ type: 'text', text: JSON.stringify(data) }], structuredContent: data };
        } catch (error) {
          return { isError: true, content: [{ type: 'text', text: error.message }] };
        }
      },
    );
  }
  await server.connect(new StdioServerTransport());
  return server;
}
