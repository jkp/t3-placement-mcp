import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { createPlacementServer } from './mcp-server.mjs';

export function createServer(options) {
  return createPlacementServer(options);
}

void serveStdio(() => createPlacementServer());
