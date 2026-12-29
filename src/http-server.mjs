import http from 'node:http';
import { readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  createMcpHandler,
  hostHeaderValidationResponse,
  originValidationResponse,
  localhostAllowedHostnames,
  localhostAllowedOrigins,
  DEFAULT_MAX_REQUEST_BODY_SIZE,
} from '@modelcontextprotocol/server';
import { createPlacementServer } from './mcp-server.mjs';

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1']);

// /proc/net/tcp{,6} address form: IPv4 bytes reversed; ::1 as four little-endian words.
const procAddress = address => address === '::1'
  ? '00000000000000000000000001000000'
  : /^\d+\.\d+\.\d+\.\d+$/.test(address)
    ? address.split('.').reverse().map(b => Number(b).toString(16).padStart(2, '0')).join('').toUpperCase()
    : null;
const procEndpoint = (address, port) => `${procAddress(address)}:${port.toString(16).toUpperCase().padStart(4, '0')}`;

// The uid owning the client end of a loopback connection, from Linux's socket table.
export function loopbackPeerUid(procText, { clientAddress, clientPort, serverAddress, serverPort }) {
  const want = `${procEndpoint(clientAddress, clientPort)} ${procEndpoint(serverAddress, serverPort)}`;
  for (const line of procText.split('\n')) {
    const fields = line.trim().split(/\s+/);
    if (`${fields[1]} ${fields[2]}` === want) return Number(fields[7]);
  }
  return undefined;
}

function linuxPeerUid(socket) {
  const table = ['/proc/net/tcp', '/proc/net/tcp6'].map(path => { try { return readFileSync(path, 'utf8'); } catch { return ''; } }).join('\n');
  return loopbackPeerUid(table, {
    clientAddress: socket.remoteAddress, clientPort: socket.remotePort,
    serverAddress: socket.localAddress, serverPort: socket.localPort,
  });
}

async function readBodyLimited(req, maxBytes) {
  const declared = Number(req.headers['content-length']);
  if (Number.isFinite(declared) && declared > maxBytes) {
    return { tooLarge: true, body: null };
  }
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > maxBytes) return { tooLarge: true, body: null };
    chunks.push(chunk);
  }
  return { tooLarge: false, body: Buffer.concat(chunks) };
}

function nodeHeadersToWeb(headers) {
  const out = new Headers();
  for (const [key, value] of Object.entries(headers)) {
    if (value === undefined) continue;
    if (Array.isArray(value)) {
      for (const v of value) out.append(key, v);
    } else {
      out.set(key, value);
    }
  }
  return out;
}

async function writeWebResponse(res, webRes) {
  res.statusCode = webRes.status;
  for (const [key, value] of webRes.headers.entries()) {
    res.setHeader(key, value);
  }
  if (!webRes.body) {
    res.end();
    return;
  }
  const reader = webRes.body.getReader();
  const cancelStream = () => { reader.cancel().catch(() => {}); };
  res.once('close', cancelStream);
  if (res.destroyed) cancelStream();
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!res.write(value) && !res.destroyed) {
        await new Promise(resolve => {
          const done = () => {
            res.off('drain', done);
            res.off('close', done);
            res.off('error', done);
            resolve();
          };
          res.once('drain', done);
          res.once('close', done);
          res.once('error', done);
        });
      }
    }
  } finally {
    reader.releaseLock();
    res.end();
  }
}

export async function startHttpServer({
  host = process.env.T3_PLACEMENT_HTTP_HOST?.trim() || '127.0.0.1',
  port = process.env.T3_PLACEMENT_HTTP_PORT?.trim() ? Number(process.env.T3_PLACEMENT_HTTP_PORT) : 9449,
  configPath = process.env.T3_PLACEMENT_CONFIG,
  allowedHosts = (process.env.T3_PLACEMENT_ALLOWED_HOSTS ?? '')
    .split(',')
    .map(s => s.trim())
    .filter(Boolean),
  maxRequestBodySize = DEFAULT_MAX_REQUEST_BODY_SIZE,
  // shortcut: macOS has no socket table to read, so any local user is trusted; check there too before running on a shared Mac.
  peerUid = process.platform === 'linux' ? linuxPeerUid : null,
} = {}) {
  const normalizedHost = host === '[::1]' ? '::1' : host;
  if (!LOOPBACK_HOSTS.has(normalizedHost)) {
    throw new Error(`t3-placement HTTP server must bind to a loopback address, got ${host}`);
  }
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`Invalid HTTP port: ${port}`);
  }

  let configAllowedHosts = [];
  try {
    const resolvedPath = configPath ?? join(homedir(), '.config/t3-placement-mcp/config.json');
    const parsed = JSON.parse(await readFile(resolvedPath, 'utf8'));
    if (Array.isArray(parsed?.http?.allowedHosts)) {
      configAllowedHosts = parsed.http.allowedHosts.filter(h => typeof h === 'string' && h.trim()).map(h => h.trim());
    }
  } catch {}

  const allAllowedHosts = [...new Set([...allowedHosts, ...configAllowedHosts])];
  const permittedHostnames = [...new Set([...localhostAllowedHostnames(), ...allAllowedHosts])];
  const permittedOrigins = [
    ...localhostAllowedOrigins(),
    ...allAllowedHosts.map(h => `https://${h}`),
  ];

  const mcpHandler = createMcpHandler(() => createPlacementServer({ configPath }), {
    responseMode: 'auto',
    maxRequestBodySize,
  });

  const server = http.createServer(async (req, res) => {
    try {
      const hostHeader = req.headers.host ?? `${host}:${port}`;
      const url = new URL(req.url ?? '/', `http://${hostHeader}`);

      if (url.pathname === '/healthz') {
        if (req.method !== 'GET' && req.method !== 'HEAD') {
          res.writeHead(405, { 'content-type': 'application/json', allow: 'GET, HEAD' });
          res.end(JSON.stringify({ error: 'method_not_allowed' }));
          return;
        }
        const payload = JSON.stringify({ ok: true, service: 't3-placement', version: '0.2.0' });
        res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
        res.end(req.method === 'HEAD' ? '' : payload);
        return;
      }

      if (url.pathname !== '/mcp') {
        res.writeHead(404, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'not_found' }));
        return;
      }

      const headers = nodeHeadersToWeb(req.headers);
      const method = req.method ?? 'GET';
      const hasBody = method !== 'GET' && method !== 'HEAD';
      let body;
      if (hasBody) {
        const read = await readBodyLimited(req, maxRequestBodySize);
        if (read.tooLarge) {
          res.writeHead(413, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: 'payload_too_large' }));
          return;
        }
        body = read.body;
      }

      const webRequest = new Request(url, {
        method,
        headers,
        ...(hasBody ? { body } : {}),
      });

      const rejected =
        hostHeaderValidationResponse(webRequest, permittedHostnames) ??
        originValidationResponse(webRequest, permittedOrigins);
      if (rejected) {
        await writeWebResponse(res, rejected);
        return;
      }

      const webResponse = await mcpHandler.fetch(webRequest);
      await writeWebResponse(res, webResponse);
    } catch {
      if (!res.headersSent) {
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'internal_server_error' }));
      } else {
        res.end();
      }
    }
  });

  // On a shared host other users reach loopback too: only this user's processes may use the server.
  // Synchronous, so the socket closes before the HTTP parser reads a byte.
  if (peerUid) {
    server.on('connection', socket => {
      let uid;
      try { uid = peerUid(socket); } catch {}
      if (uid !== process.getuid()) socket.destroy();
    });
  }

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, normalizedHost, () => {
      server.off('error', reject);
      resolve();
    });
  });

  const addr = server.address();
  const boundPort = typeof addr === 'object' && addr ? addr.port : port;
  const boundHost = typeof addr === 'object' && addr ? addr.address : host;

  return {
    server,
    host: boundHost,
    port: boundPort,
    url: `http://${boundHost}:${boundPort}/mcp`,
    healthUrl: `http://${boundHost}:${boundPort}/healthz`,
    async close() {
      await mcpHandler.close();
      await new Promise((resolve, reject) => server.close(err => (err ? reject(err) : resolve())));
    },
  };
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  const running = await startHttpServer();
  process.stderr.write(`t3-placement HTTP MCP listening on ${running.url}\n`);
  const shutdown = async () => {
    await running.close();
    process.exit(0);
  };
  process.once('SIGTERM', shutdown);
  process.once('SIGINT', shutdown);
}
