import { createServer, request as httpRequest } from 'node:http';
import { join } from 'node:path';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { Client } from '@modelcontextprotocol/client';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { startHttpServer } from '../src/http-server.mjs';
import { clearCaches } from '../src/service.mjs';
import { fixture } from './fixture.mjs';

test('http-server refuses non-loopback bind addresses', async () => {
  await assert.rejects(
    () => startHttpServer({ host: '0.0.0.0', port: 0 }),
    /loopback/i,
  );
});

test('end-to-end: Streamable HTTP MCP serves /healthz, validates Host/Origin, and handles cross-host senderEnvironmentId calls', async t => {
  clearCaches();
  const tkol = await fixture(t, { environmentId: 'tkol' });
  const orchestra = await fixture(t, { environmentId: 'orchestra' });

  const nicelyServer = createServer((req, res) => {
    res.setHeader('content-type', 'application/json');
    if (req.url === '/tkol/v1/status') {
      res.end(JSON.stringify({
        schema_version: 1, host: 'tkol', ts_ms: Date.now(),
        cpus_nominal: 14, cpus_pool: 10, cpus_used: 0, cores_busy: 1.5,
        mem_budget_mb: 27648, mem_reserved_mb: 0, mem_avail_mb: 12000,
        mem_pressure: 'normal', mem_backstop: false,
        running: 0, queued: 0, queue_oldest_age_s: 0, active_threads: [],
      }));
    } else if (req.url === '/orchestra/v1/status') {
      res.end(JSON.stringify({
        schema_version: 1, host: 'orchestra', ts_ms: Date.now(),
        cpus_nominal: 24, cpus_pool: 21, cpus_used: 0, cores_busy: 1,
        mem_budget_mb: 23873, mem_reserved_mb: 0, mem_avail_mb: 20000,
        mem_pressure: 'psi 0.01%', mem_backstop: false,
        running: 0, queued: 0, queue_oldest_age_s: 0, active_threads: [],
      }));
    } else {
      res.writeHead(404);
      res.end('{}');
    }
  });
  await new Promise(resolve => nicelyServer.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => nicelyServer.close(resolve)));
  const nicelyOrigin = `http://127.0.0.1:${nicelyServer.address().port}`;

  const configPath = join(tkol.root, 'http-config.json');
  const reservationsFile = join(tkol.root, 'reservations.json');
  await writeFile(tkol.prefsPath, JSON.stringify({ loadBalancingEnabled: true, loadBalancingWeights: { tkol: 50, orchestra: 50 } }));
  await writeFile(configPath, JSON.stringify({
    preferencesFile: tkol.prefsPath,
    localEnvironmentId: 'tkol',
    reservationsFile,
    hosts: [
      { environmentId: 'tkol', label: 'tkol', t3Origin: tkol.origin, sessionFile: tkol.sessionFile, nicelyStatusUrl: `${nicelyOrigin}/tkol/v1/status` },
      { environmentId: 'orchestra', label: 'orchestra', t3Origin: orchestra.origin, sessionFile: orchestra.sessionFile, nicelyStatusUrl: `${nicelyOrigin}/orchestra/v1/status` },
    ],
  }));

  const httpServer = await startHttpServer({
    host: '127.0.0.1',
    port: 0,
    configPath,
    allowedHosts: ['laptop.example.ts.net'],
  });
  t.after(() => httpServer.close());

  // /healthz check
  const health = await fetch(httpServer.healthUrl);
  assert.equal(health.status, 200);
  const healthJson = await health.json();
  assert.equal(healthJson.ok, true);
  assert.equal(healthJson.service, 't3-placement');

  // Disallowed Host header must be rejected (403).
  const badHostStatus = await new Promise((resolve, reject) => {
    const req = httpRequest(
      { host: '127.0.0.1', port: httpServer.port, path: '/mcp', method: 'POST', headers: { host: 'evil.example:9449', 'content-type': 'application/json' } },
      res => { res.resume(); resolve(res.statusCode); },
    );
    req.on('error', reject);
    req.end('{}');
  });
  assert.equal(badHostStatus, 403);

  // Cross-origin browser request must be rejected (403).
  const badOrigin = await fetch(httpServer.url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: 'https://evil.example' },
    body: '{}',
  });
  assert.equal(badOrigin.status, 403);

  // Real MCP client over StreamableHTTPClientTransport.
  const client = new Client({ name: 'http-placement-test', version: '1' });
  const transport = new StreamableHTTPClientTransport(new URL(httpServer.url));
  t.after(() => client.close());
  await client.connect(transport);

  const tools = (await client.listTools()).tools.map(tool => tool.name);
  assert.deepEqual(tools, [
    'choose_delegate_environment',
    'confirm_delegate_placement',
    'release_delegate_placement',
    'report_delegate_launch_failure',
  ]);

  // Omitting senderEnvironmentId defaults to server localEnvironmentId ('tkol'), so hostAffinity='local' picks tkol even though orchestra scores higher.
  const fromDefault = (await client.callTool({
    name: 'choose_delegate_environment',
    arguments: {
      repository: 'github.com/example/app',
      providerInstanceId: 'claudeAgent',
      model: 'opus',
      isolation: 'worktree',
      hostAffinity: 'local',
      reserve: false,
    },
  })).structuredContent;
  assert.equal(fromDefault.status, 'selected');
  assert.equal(fromDefault.target.environmentId, 'tkol');
  assert.equal(fromDefault.dispatchVia, 'delegate_task');

  // Passing senderEnvironmentId='orchestra' without hostAffinity selects higher-scoring orchestra with a reservation.
  const fromOrch = (await client.callTool({
    name: 'choose_delegate_environment',
    arguments: {
      repository: 'github.com/example/app',
      providerInstanceId: 'claudeAgent',
      model: 'opus',
      isolation: 'worktree',
      senderEnvironmentId: 'orchestra',
    },
  })).structuredContent;
  assert.equal(fromOrch.status, 'selected');
  assert.equal(fromOrch.target.environmentId, 'orchestra');
  assert.equal(fromOrch.dispatchVia, 'delegate_task');
  assert.ok(fromOrch.reservation?.reservationId);

  // Confirm & release round-trip over HTTP.
  const conf = (await client.callTool({
    name: 'confirm_delegate_placement',
    arguments: { reservationId: fromOrch.reservation.reservationId, threadId: 'thread:http-1' },
  })).structuredContent;
  assert.equal(conf.confirmed, true);

  const rel = (await client.callTool({
    name: 'release_delegate_placement',
    arguments: { reservationId: fromOrch.reservation.reservationId },
  })).structuredContent;
  assert.equal(rel.released, true);
});

test('loopbackPeerUid finds the uid owning the client end of a loopback connection, and nothing else', async () => {
  const { loopbackPeerUid } = await import('../src/http-server.mjs');
  // Real /proc/net/tcp rows: client 127.0.0.1:51234 -> server 127.0.0.1:9449, the server's accepted end, and an unrelated socket on the same ports.
  const proc = [
    '  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode',
    '   0: 0100007F:24E9 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 1 1 0000000000000000 100 0 0 10 0',
    '   1: 0100007F:C822 0100007F:24E9 01 00000000:00000000 00:00000000 00000000  1001        0 2 1 0000000000000000 20 4 30 10 -1',
    '   2: 0100007F:24E9 0100007F:C822 01 00000000:00000000 00:00000000 00000000  1000        0 3 1 0000000000000000 20 4 30 10 -1',
    '   3: 0200007F:C822 0100007F:24E9 01 00000000:00000000 00:00000000 00000000  1000        0 4 1 0000000000000000 20 4 30 10 -1',
  ].join('\n');
  const conn = { clientAddress: '127.0.0.1', clientPort: 51234, serverAddress: '127.0.0.1', serverPort: 9449 };
  assert.equal(loopbackPeerUid(proc, conn), 1001);
  assert.equal(loopbackPeerUid(proc, { ...conn, clientPort: 51235 }), undefined);
  const proc6 = '  sl  local_address rem_address\n   0: 00000000000000000000000001000000:C822 00000000000000000000000001000000:24E9 01 00000000:00000000 00:00000000 00000000  1002 0 5';
  assert.equal(loopbackPeerUid(proc6, { ...conn, clientAddress: '::1', serverAddress: '::1' }), 1002);
});

test('http-server drops connections from another local user before reading a request', async t => {
  let owner = process.getuid() + 1;
  const running = await startHttpServer({ port: 0, peerUid: () => owner });
  t.after(() => running.close());
  await assert.rejects(fetch(running.healthUrl));
  owner = process.getuid();
  assert.equal((await fetch(running.healthUrl)).status, 200);
});

test('http-server frees a listening stream when its client disconnects', async t => {
  const httpServer = await startHttpServer({ host: '127.0.0.1', port: 0, configPath: '/nonexistent', peerUid: null });
  t.after(() => httpServer.close());
  const protocolVersion = '2026-07-28';
  const body = JSON.stringify({
    jsonrpc: '2.0',
    id: 1,
    method: 'subscriptions/listen',
    params: {
      notifications: { toolsListChanged: true },
      _meta: {
        'io.modelcontextprotocol/protocolVersion': protocolVersion,
        'io.modelcontextprotocol/clientInfo': { name: 'test', version: '1' },
        'io.modelcontextprotocol/clientCapabilities': {},
      },
    },
  });
  const listenThenDisconnect = () => new Promise((resolve, reject) => {
    const req = httpRequest(httpServer.url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'mcp-protocol-version': protocolVersion,
        'mcp-method': 'subscriptions/listen',
      },
    }, res => res.once('data', chunk => {
      req.destroy();
      resolve(String(chunk));
    }));
    req.once('error', reject);
    req.end(body);
  });

  const moreThanTheServerHoldsAtOnce = 1100;
  for (let client = 1; client <= moreThanTheServerHoldsAtOnce; client++) {
    assert.match(await listenThenDisconnect(), /subscriptions\/acknowledged/, `client ${client} was refused`);
  }
});
