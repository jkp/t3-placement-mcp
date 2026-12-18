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
    'report_delegate_launch_failure',
  ]);
  const args = { repository: 'github.com/example/app', providerInstanceId: 'claudeAgent', model: 'opus', isolation: 'shared' };
  const result = await client.callTool({ name: 'choose_delegate_environment', arguments: args });
  assert.equal(result.structuredContent.target.environmentId, 'local');
  assert.equal(result.structuredContent.needsClone, false);
  const unregistered = { ...args, repository: 'github.com/example/other', isolation: 'worktree' };
  assert.equal((await client.callTool({ name: 'choose_delegate_environment', arguments: { ...unregistered, allowClone: false } })).structuredContent.status, 'unavailable');
  const config = JSON.parse(await readFile(f.configPath, 'utf8'));
  await writeFile(f.configPath, JSON.stringify({ ...config, cloneRoot: '/srv/src' }));
  const cold = (await client.callTool({ name: 'choose_delegate_environment', arguments: unregistered })).structuredContent;
  assert.equal(cold.status, 'selected');
  assert.deepEqual([cold.target.environmentId, cold.target.projectId, cold.needsClone], ['local', null, true]);
  assert.deepEqual(cold.clone, { repository: 'github.com/example/other', remoteUrl: 'https://github.com/example/other.git', destinationPath: '/srv/src/other', title: 'other' });
  await writeFile(f.prefsPath, JSON.stringify({ loadBalancingEnabled: false, loadBalancingWeights: {} }));
  const disabled = await client.callTool({ name: 'choose_delegate_environment', arguments: args });
  assert.equal(disabled.structuredContent.status, 'disabled');
});

test('end-to-end: a configured role ladder falls past a rung no host can serve, honours reported launch failures, and bad selections are rejected', async t => {
  const f = await fixture(t);
  const config = JSON.parse(await readFile(f.configPath, 'utf8'));
  config.ladders = { builder: ['codex:other:high', 'claudeAgent:opus:medium'] };
  await writeFile(f.configPath, JSON.stringify(config));
  const transport = new StdioClientTransport({ command: process.execPath, args: [fileURLToPath(new URL('../src/server.mjs', import.meta.url))], env: { ...process.env, T3_PLACEMENT_CONFIG: f.configPath }, stderr: 'pipe' });
  const client = new Client({ name: 'ladder-test', version: '1' });
  t.after(() => client.close());
  await client.connect(transport);
  const base = { repository: 'github.com/example/app', isolation: 'shared' };
  const res = await client.callTool({ name: 'choose_delegate_environment', arguments: { ...base, role: 'builder' } });
  assert.equal(res.structuredContent.status, 'selected');
  assert.deepEqual([res.structuredContent.target.providerInstanceId, res.structuredContent.target.effort], ['claudeAgent', 'medium']);
  assert.equal(res.structuredContent.skipped[0].rung, 'codex:other:high');
  const report = (extra = {}) => client.callTool({ name: 'report_delegate_launch_failure', arguments: { providerInstanceId: 'claudeAgent', model: 'opus', reason: 'stuck in starting', ...extra } });
  assert.equal((await report({ environmentId: 'elsewhere' })).structuredContent.recorded, true);
  assert.equal((await client.callTool({ name: 'choose_delegate_environment', arguments: { ...base, role: 'builder' } })).structuredContent.status, 'selected');
  assert.equal((await report({ until: '2000-01-01T00:00:00Z' })).isError, true);
  assert.equal((await report()).structuredContent.recorded, true);
  const cooled = await client.callTool({ name: 'choose_delegate_environment', arguments: { ...base, role: 'builder' } });
  assert.equal(cooled.structuredContent.status, 'unavailable');
  assert.match(cooled.structuredContent.skipped[1].reason, /launch cooldown until .*: stuck in starting/);
  const both = await client.callTool({ name: 'choose_delegate_environment', arguments: { ...base, role: 'builder', providerInstanceId: 'claudeAgent', model: 'opus' } });
  assert.equal(both.isError, true);
  const unknown = await client.callTool({ name: 'choose_delegate_environment', arguments: { ...base, role: 'nobody' } });
  assert.equal(unknown.isError, true);
  await writeFile(join(f.root, 'cooldowns.json'), '{not json');
  const corrupt = await client.callTool({ name: 'choose_delegate_environment', arguments: { ...base, role: 'builder' } });
  assert.equal(corrupt.structuredContent.status, 'selected', 'an unreadable cooldown file must not stop placement');
});

test('end-to-end: remote worktrees select a remote host without sender capability and accept deprecated dispatchMode', async t => {
  const local = await fixture(t);
  const remote = await fixture(t, { environmentId: 'remote' });
  const config = JSON.parse(await readFile(local.configPath, 'utf8'));
  config.hosts.push({ environmentId: 'remote', label: 'remote', sessionFile: remote.sessionFile, baseDir: remote.root });
  await writeFile(local.configPath, JSON.stringify(config));
  await writeFile(local.prefsPath, JSON.stringify({ loadBalancingEnabled: true, loadBalancingWeights: { local: 0, remote: 100 } }));
  const transport = new StdioClientTransport({ command: process.execPath, args: [fileURLToPath(new URL('../src/server.mjs', import.meta.url))], env: { ...process.env, T3_PLACEMENT_CONFIG: local.configPath }, stderr: 'pipe' });
  const client = new Client({ name: 'remote-builder-test', version: '1' });
  t.after(() => client.close());
  await client.connect(transport);
  const base = { repository: 'github.com/example/app', providerInstanceId: 'claudeAgent', model: 'opus', isolation: 'worktree' };
  const baseline = await client.callTool({ name: 'choose_delegate_environment', arguments: base });
  assert.notEqual(baseline.isError, true);
  assert.equal(baseline.structuredContent.status, 'selected');
  assert.equal(baseline.structuredContent.target?.environmentId, 'remote');
  assert.equal(baseline.structuredContent.isolation, 'worktree');
  assert.equal(baseline.structuredContent.dispatchVia, 'delegate_task');
  for (const dispatchMode of ['delegate_task', 'sub_coordinator']) {
    const res = await client.callTool({ name: 'choose_delegate_environment', arguments: { ...base, dispatchMode } });
    assert.notEqual(res.isError, true, dispatchMode);
    assert.equal(res.structuredContent.status, 'selected', dispatchMode);
    assert.deepEqual(res.structuredContent.target, baseline.structuredContent.target, dispatchMode);
    assert.equal(res.structuredContent.dispatchVia, 'delegate_task', dispatchMode);
  }
});

test('end-to-end: nicely-backed MCP splits parallel burst, respects reserve:false reads, auto-releases active_threads, and handles nicely fallback', async t => {
  const orchestra = await fixture(t, { environmentId: 'orchestra' });
  const tkol = await fixture(t, { environmentId: 'tkol' });

  let orchestraNicelyDown = false;
  const orchState = {
    schema_version: 1, host: 'orchestra', ts_ms: Date.now(),
    cpus_nominal: 24, cpus_pool: 21, cpus_used: 0, cores_busy: 1.5,
    mem_budget_mb: 23873, mem_reserved_mb: 0, mem_avail_mb: 20500,
    mem_pressure: 'psi 0.01%', mem_backstop: false,
    running: 0, queued: 0, queue_oldest_age_s: 0, active_threads: [],
  };
  const tkolState = {
    schema_version: 1, host: 'tkol', ts_ms: Date.now(),
    cpus_nominal: 14, cpus_pool: 10, cpus_used: 0, cores_busy: 2,
    mem_budget_mb: 27648, mem_reserved_mb: 0, mem_avail_mb: 9675,
    mem_pressure: 'normal', mem_backstop: false,
    running: 0, queued: 0, queue_oldest_age_s: 0, active_threads: [],
  };

  const nicelyServer = createServer((req, res) => {
    res.setHeader('content-type', 'application/json');
    if (req.url === '/orchestra/v1/status') {
      if (orchestraNicelyDown) {
        res.writeHead(503);
        res.end('{"error":"down"}');
      } else {
        res.end(JSON.stringify({ ...orchState, ts_ms: Date.now() }));
      }
    } else if (req.url === '/tkol/v1/status') {
      res.end(JSON.stringify({ ...tkolState, ts_ms: Date.now() }));
    } else {
      res.writeHead(404);
      res.end('{}');
    }
  });
  await new Promise(resolve => nicelyServer.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => nicelyServer.close(resolve)));
  const nicelyOrigin = `http://127.0.0.1:${nicelyServer.address().port}`;

  const configPath = join(orchestra.root, 'v2-config.json');
  const reservationsFile = join(orchestra.root, 'reservations.json');
  const decisionsLogFile = join(orchestra.root, 'decisions.jsonl');
  await writeFile(orchestra.prefsPath, JSON.stringify({ loadBalancingEnabled: true, loadBalancingWeights: { orchestra: 50, tkol: 50 } }));
  await writeFile(configPath, JSON.stringify({
    preferencesFile: orchestra.prefsPath,
    localEnvironmentId: 'orchestra',
    reservationsFile,
    decisionsLogFile,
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

  const reqArgs = { repository: 'github.com/example/app', providerInstanceId: 'claudeAgent', model: 'opus', isolation: 'worktree' };
  // Fire 12 placements concurrently so both hosts fill up and overflow defers.
  const results = await Promise.all(Array.from({ length: 12 }, () => client.callTool({ name: 'choose_delegate_environment', arguments: reqArgs })));
  const structured = results.map(r => r.structuredContent);
  const selected = structured.filter(r => r.status === 'selected');
  const deferred = structured.filter(r => r.status === 'unavailable');

  assert.ok(selected.some(r => r.target.environmentId === 'orchestra'));
  assert.ok(selected.some(r => r.target.environmentId === 'tkol'));
  assert.ok(selected.every(r => r.dispatchVia === 'delegate_task'));
  assert.ok(deferred.length >= 1, 'overflow calls must defer once projected headroom is full');
  assert.ok(deferred.every(r => r.retryAfterSeconds > 0));

  // Probe with reserve:false MUST still observe existing pending reservations (stays unavailable when full).
  const probeFull = (await client.callTool({ name: 'choose_delegate_environment', arguments: { ...reqArgs, reserve: false } })).structuredContent;
  assert.equal(probeFull.status, 'unavailable');
  assert.ok(probeFull.candidates.every(c => c.pendingCount > 0));

  // Confirm one orchestra reservation with threadId, then mark it active in nicely WITHOUT releasing tkol first.
  const firstOrch = selected.find(r => r.target.environmentId === 'orchestra');
  const orchSelectedCount = selected.filter(r => r.target.environmentId === 'orchestra').length;
  const confirmed = (await client.callTool({
    name: 'confirm_delegate_placement',
    arguments: { reservationId: firstOrch.reservation.reservationId, threadId: 'thread:wave1-b2' },
  })).structuredContent;
  assert.equal(confirmed.confirmed, true);

  orchState.active_threads = ['thread:wave1-b2'];
  // Probe with reserve:false so we prove auto-release reduced orchestra's pendingCount by 1 and removed it from disk!
  const probeAfterAutoRelease = (await client.callTool({ name: 'choose_delegate_environment', arguments: { ...reqArgs, reserve: false } })).structuredContent;
  assert.equal(probeAfterAutoRelease.status, 'selected');
  assert.equal(probeAfterAutoRelease.target.environmentId, 'orchestra');
  assert.equal(probeAfterAutoRelease.reservation, undefined);
  const orchDiag = probeAfterAutoRelease.candidates.find(c => c.environmentId === 'orchestra');
  assert.equal(orchDiag.pendingCount, orchSelectedCount - 1);
  const persistedAfterAuto = JSON.parse(await readFile(reservationsFile, 'utf8'));
  assert.equal(persistedAfterAuto.some(r => r.id === firstOrch.reservation.reservationId), false);

  // Release one tkol reservation explicitly and test nicely-down fallback on orchestra.
  const firstTkol = selected.find(r => r.target.environmentId === 'tkol');
  const released = (await client.callTool({
    name: 'release_delegate_placement',
    arguments: { reservationId: firstTkol.reservation.reservationId },
  })).structuredContent;
  assert.equal(released.released, true);

  orchestraNicelyDown = true;
  const fallbackRes = (await client.callTool({ name: 'choose_delegate_environment', arguments: { ...reqArgs, reserve: false } })).structuredContent;
  assert.equal(fallbackRes.status, 'selected');
  assert.equal(fallbackRes.target.environmentId, 'tkol', 'healthy nicely host must beat degraded t3_fallback host');
  const fallbackOrch = fallbackRes.candidates.find(c => c.environmentId === 'orchestra');
  assert.equal(fallbackOrch.loadSource, 't3_fallback');
  assert.match(fallbackOrch.nicelyError ?? '', /503/);

  // Verify decisions.jsonl logged every placement decision cleanly without leaking tokens.
  const logLines = (await readFile(decisionsLogFile, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  assert.ok(logLines.length >= 14);
  assert.ok(logLines.some(entry => entry.status === 'selected' && entry.reservationId));
  assert.ok(logLines.some(entry => entry.status === 'unavailable' && entry.retryAfterSeconds > 0));
  assert.equal(JSON.stringify(logLines).includes('Bearer'), false);
});

test('end-to-end: host without nicelyStatusUrl never uses stale cached T3 resources even if eligibilityCacheTtlMs is high', async t => {
  const f = await fixture(t, { environmentId: 'local' });
  const config = JSON.parse(await readFile(f.configPath, 'utf8'));
  config.eligibilityCacheTtlMs = 60_000;
  await writeFile(f.configPath, JSON.stringify(config));

  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [fileURLToPath(new URL('../src/server.mjs', import.meta.url))],
    env: { ...process.env, T3_PLACEMENT_CONFIG: f.configPath },
    stderr: 'pipe',
  });
  const client = new Client({ name: 'fresh-t3-test', version: '1' });
  t.after(() => client.close());
  await client.connect(transport);

  const args = { repository: 'github.com/example/app', providerInstanceId: 'claudeAgent', model: 'opus', isolation: 'shared' };
  const first = (await client.callTool({ name: 'choose_delegate_environment', arguments: args })).structuredContent;
  assert.equal(first.status, 'selected');
  const second = (await client.callTool({ name: 'choose_delegate_environment', arguments: args })).structuredContent;
  assert.equal(second.status, 'selected');
  assert.ok(second.candidates[0].resources.sampledAt >= first.candidates[0].resources.sampledAt);
});

test('a worker with no desktop client-settings places from weights inline in its config', async t => {
  const { choose } = await import('../src/service.mjs');
  const f = await fixture(t);
  const config = JSON.parse(await readFile(f.configPath, 'utf8'));
  delete config.preferencesFile;
  const args = { repository: 'github.com/example/app', providerInstanceId: 'claudeAgent', model: 'opus', isolation: 'shared' };
  await writeFile(f.configPath, JSON.stringify({ ...config, loadBalancing: { enabled: true, weights: {} } }));
  assert.equal((await choose(args, f.configPath)).target.environmentId, 'local');
  await writeFile(f.configPath, JSON.stringify({ ...config, loadBalancing: { enabled: true, weights: { local: 0 } } }));
  assert.equal((await choose(args, f.configPath)).status, 'unavailable');
});

test('a host whose cached projects lack the repository is read again, so a just-registered clone is used rather than cloned twice', async t => {
  const { choose } = await import('../src/service.mjs');
  const repositories = [];
  const f = await fixture(t, { repositories });
  const nicelyServer = createServer((req, res) => {
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({
      schema_version: 1, host: 'local', ts_ms: Date.now(), cpus_nominal: 24, cpus_pool: 21, cpus_used: 0, cores_busy: 1.5,
      mem_budget_mb: 23873, mem_reserved_mb: 0, mem_avail_mb: 20500, mem_pressure: 'psi 0.01%', mem_backstop: false,
      running: 0, queued: 0, queue_oldest_age_s: 0, active_threads: [],
    }));
  });
  await new Promise(resolve => nicelyServer.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => nicelyServer.close(resolve)));
  const config = JSON.parse(await readFile(f.configPath, 'utf8'));
  config.reservationsFile = null;
  config.hosts[0].nicelyStatusUrl = `http://127.0.0.1:${nicelyServer.address().port}/v1/status`;
  await writeFile(f.configPath, JSON.stringify(config));
  const args = { repository: 'github.com/example/app', providerInstanceId: 'claudeAgent', model: 'opus', isolation: 'worktree' };
  assert.equal((await choose(args, f.configPath)).needsClone, true);
  repositories.push(args.repository);
  const warm = await choose(args, f.configPath);
  assert.deepEqual([warm.needsClone, warm.target.projectId], [false, 'project']);
});
