import { McpServer } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { choose, inputSchema } from './service.mjs';

export function createServer() {
  const server = new McpServer({ name: 't3-placement', version: '0.1.0' });
  server.registerTool('choose_delegate_environment', {
    description: 'Recommend a delegate target using saved T3 client weights, registered project/provider eligibility and fresh T3 CPU/memory samples. Does not launch, reserve capacity or change preferences. Query immediately before delegate_task; use target only when status is selected. Disabled/unavailable means defer, never silently fall back locally.',
    inputSchema,
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, async input => {
    try {
      const result = await choose(input);
      return { content: [{ type: 'text', text: JSON.stringify(result) }], structuredContent: result };
    } catch {
      return { isError: true, content: [{ type: 'text', text: 'Placement failed: check adapter configuration, saved T3 preferences and read-only session files.' }] };
    }
  });
  return server;
}
void serveStdio(createServer);
