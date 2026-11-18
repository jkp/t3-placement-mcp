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
  assert.deepEqual((await client.listTools()).tools.map(t => t.name), ['choose_delegate_environment']);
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
