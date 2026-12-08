import { createServer } from 'node:http';
import { join } from 'node:path';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { fixture } from './fixture.mjs';

test('end-to-end: MCP lists and calls placement, then honours changed preferences without restarting', async t => {
  const f = await fixture(t);
  const transport = new StdioClientTransport({ command: process.execPath, args: [fileURLToPath(new URL('../src/server.mjs', import.meta.url))], env: { ...process.env, T3_PLACEMENT_CONFIG: f.configPath }, stderr: 'pipe' });
  const client = new Client({ name: 'placement-test', version: '1' });
  t.after(() => client.close());
  await client.connect(transport);
  assert.deepEqual((await client.listTools()).tools.map(t => t.name), [
    'choose_delegate_environment',
    'confirm_delegate_placement',
    'release_delegate_placement',
  ]);
  const args = { repository: 'github.com/example/app', providerInstanceId: 'claudeAgent', model: 'opus', isolation: 'shared' };
  const result = await client.callTool({ name: 'choose_delegate_environment', arguments: args });
  assert.equal(result.structuredContent.target.environmentId, 'local');
  await writeFile(f.prefsPath, JSON.stringify({ loadBalancingEnabled: false, loadBalancingWeights: {} }));
  const disabled = await client.callTool({ name: 'choose_delegate_environment', arguments: args });
  assert.equal(disabled.structuredContent.status, 'disabled');
});

test('end-to-end: remote builders become eligible only when the sender advertises support', async t => {
  const capabilities = {};
  const local = await fixture(t, { capabilities });
  const remote = await fixture(t, { environmentId: 'remote' });
  const config = JSON.parse(await readFile(local.configPath, 'utf8'));
  config.hosts.push({ environmentId: 'remote', label: 'remote', sessionFile: remote.sessionFile, baseDir: remote.root });
  await writeFile(local.configPath, JSON.stringify(config));
  await writeFile(local.prefsPath, JSON.stringify({ loadBalancingEnabled: true, loadBalancingWeights: { local: 0, remote: 100 } }));
  const transport = new StdioClientTransport({ command: process.execPath, args: [fileURLToPath(new URL('../src/server.mjs', import.meta.url))], env: { ...process.env, T3_PLACEMENT_CONFIG: local.configPath }, stderr: 'pipe' });
  const client = new Client({ name: 'remote-builder-test', version: '1' });
  t.after(() => client.close());
  await client.connect(transport);
  const arguments_ = { repository: 'github.com/example/app', providerInstanceId: 'claudeAgent', model: 'opus', isolation: 'worktree' };
  assert.equal((await client.callTool({ name: 'choose_delegate_environment', arguments: arguments_ })).structuredContent.status, 'unavailable');
  capabilities.remoteDelegatedWorktrees = true;
  const result = (await client.callTool({ name: 'choose_delegate_environment', arguments: arguments_ })).structuredContent;
  assert.equal(result.target?.environmentId, 'remote');
  assert.equal(result.isolation, 'worktree');
});

test('end-to-end: nicely-backed MCP splits 10 parallel burst calls across hosts and auto-releases confirmed reservations', async t => {
  const orchestra = await fixture(t, { environmentId: 'orchestra' });
  const tkol = await fixture(t, { environmentId: 'tkol' });

  const orchState = {
    schema_version: 1, host: 'orchestra', ts_ms: Date.now(),
    cpus_nominal: 24, cpus_pool: 21, cpus_used: 0,
    mem_budget_mb: 23873, mem_reserved_mb: 0, mem_avail_mb: 20500,
    mem_pressure: 'psi 0.01%', mem_backstop: false,
    running: 0, queued: 0, queue_oldest_age_s: 0, active_threads: [],
  };
  const tkolState = {
    schema_version: 1, host: 'tkol', ts_ms: Date.now(),
    cpus_nominal: 14, cpus_pool: 10, cpus_used: 0,
    mem_budget_mb: 27648, mem_reserved_mb: 0, mem_avail_mb: 9675,
    mem_pressure: 'normal', mem_backstop: false,
    running: 0, queued: 0, queue_oldest_age_s: 0, active_threads: [],
  };

  const nicelyServer = createServer((req, res) => {
    res.setHeader('content-type', 'application/json');
    if (req.url === '/orchestra/v1/status') res.end(JSON.stringify({ ...orchState, ts_ms: Date.now() }));
    else if (req.url === '/tkol/v1/status') res.end(JSON.stringify({ ...tkolState, ts_ms: Date.now() }));
    else { res.writeHead(404); res.end('{}'); }
  });
  await new Promise(resolve => nicelyServer.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => nicelyServer.close(resolve)));
  const nicelyOrigin = `http://127.0.0.1:${nicelyServer.address().port}`;

  const configPath = join(orchestra.root, 'v2-config.json');
  const reservationsFile = join(orchestra.root, 'reservations.json');
  await writeFile(orchestra.prefsPath, JSON.stringify({ loadBalancingEnabled: true, loadBalancingWeights: { orchestra: 50, tkol: 50 } }));
  await writeFile(configPath, JSON.stringify({
    preferencesFile: orchestra.prefsPath,
    localEnvironmentId: 'orchestra',
    reservationsFile,
    hosts: [
      { environmentId: 'orchestra', label: 'orchestra', t3Origin: orchestra.origin, sessionFile: orchestra.sessionFile, nicelyStatusUrl: `${nicelyOrigin}/orchestra/v1/status` },
      { environmentId: 'tkol', label: 'tkol', t3Origin: tkol.origin, sessionFile: tkol.sessionFile, nicelyStatusUrl: `${nicelyOrigin}/tkol/v1/status` },
    ],
  }));

  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [fileURLToPath(new URL('../src/server.mjs', import.meta.url))],
    env: { ...process.env, T3_PLACEMENT_CONFIG: configPath },
    stderr: 'pipe',
  });
  const client = new Client({ name: 'nicely-e2e-test', version: '1' });
  t.after(() => client.close());
  await client.connect(transport);

  const reqArgs = { repository: 'github.com/example/app', providerInstanceId: 'claudeAgent', model: 'opus', isolation: 'worktree', dispatchMode: 'sub_coordinator' };
  // Fire all 10 placements concurrently (simulating a parallel Wave 1 coordinator turn).
  const results = await Promise.all(Array.from({ length: 10 }, () => client.callTool({ name: 'choose_delegate_environment', arguments: reqArgs })));
  const structured = results.map(r => r.structuredContent);
  assert.ok(structured.every(r => r.status === 'selected' && r.reservation?.reservationId));
  assert.equal(structured.filter(r => r.target.environmentId === 'orchestra').length, 7);
  assert.equal(structured.filter(r => r.target.environmentId === 'tkol').length, 3);
  assert.ok(structured.filter(r => r.target.environmentId === 'tkol').every(r => r.dispatchVia === 'sub_coordinator'));

  // Confirm one orchestra reservation with threadId, then mark it active in nicely -> auto-releases!
  const firstOrch = structured.find(r => r.target.environmentId === 'orchestra');
  const confirmed = (await client.callTool({
    name: 'confirm_delegate_placement',
    arguments: { reservationId: firstOrch.reservation.reservationId, threadId: 'thread:wave1-b2' },
  })).structuredContent;
  assert.equal(confirmed.confirmed, true);

  // Release one tkol reservation explicitly -> opens headroom back up cleanly.
  const firstTkol = structured.find(r => r.target.environmentId === 'tkol');
  const released = (await client.callTool({
    name: 'release_delegate_placement',
    arguments: { reservationId: firstTkol.reservation.reservationId },
  })).structuredContent;
  assert.equal(released.released, true);

  // With wave1-b2 now visible in orchestra active_threads, another build fits on orchestra again.
  orchState.active_threads = ['thread:wave1-b2'];
  const afterRelease = (await client.callTool({ name: 'choose_delegate_environment', arguments: reqArgs })).structuredContent;
  assert.equal(afterRelease.status, 'selected');
});
