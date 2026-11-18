import { test } from 'node:test';
import assert from 'node:assert/strict';
import { choosePlacement } from '../src/placement.mjs';

const input = { repository: 'github.com/example/app', providerInstanceId: 'claudeAgent', model: 'opus', isolation: 'shared' };
const prefs = { loadBalancingEnabled: true, loadBalancingWeights: { local: 50, remote: 100 } };
const host = (environmentId, cpuUtilization, extra = {}) => ({
  environmentId, label: environmentId, serverVersion: 'test',
  resources: { sampledAt: 1000, cpuUtilization, cpuCount: 10, availableMemoryBytes: 50, totalMemoryBytes: 100 },
  receivedAt: 1000, projects: [{ id: environmentId + '-project', repository: input.repository }],
  providers: [{ instanceId: 'claudeAgent', enabled: true, installed: true, status: 'ready', auth: 'authenticated', models: ['opus'] }],
  projectOverrides: {}, ...extra,
});

test('returns the exact remote target when saved weights and resources favour it', () => {
  const result = choosePlacement(input, prefs, [host('local', .8), host('remote', .1)], 'local', 1000);
  assert.equal(result.status, 'selected');
  assert.deepEqual(result.target, { environmentId: 'remote', projectId: 'remote-project', providerInstanceId: 'claudeAgent', model: 'opus' });
});

test('zero weight excludes a host, and an overloaded local host is never a fallback', () => {
  const result = choosePlacement(input, { ...prefs, loadBalancingWeights: { remote: 0 } }, [host('local', .99), host('remote', 0)], 'local', 1000);
  assert.equal(result.status, 'unavailable');
  assert.equal(result.target, undefined);
});

test('does not override the disabled auto-balance preference', () => {
  assert.equal(choosePlacement(input, { ...prefs, loadBalancingEnabled: false }, [host('local', 0)], 'local', 1000).status, 'disabled');
});

test('missing project, model, disabled project provider, stale readings and errors exclude hosts', () => {
  for (const extra of [
    { projects: [] },
    { providers: [{ instanceId: 'claudeAgent', enabled: false, installed: true, models: ['opus'] }] },
    { providers: [{ instanceId: 'claudeAgent', enabled: true, installed: true, status: 'ready', models: ['other'] }] },
    { projectOverrides: { 'remote-project': { providerInstances: { claudeAgent: { enabled: false } } } } },
    { receivedAt: -20000 }, { error: 'host unreachable' },
  ]) assert.equal(choosePlacement(input, prefs, [host('remote', 0, extra)], 'local', 1000).status, 'unavailable', JSON.stringify(extra));
});

test('remote worktree isolation is refused on this T3 build rather than silently sharing', () => {
  assert.equal(choosePlacement({ ...input, isolation: 'worktree' }, prefs, [host('remote', 0)], 'local', 1000).status, 'unavailable');
});

test('rejects ambiguous duplicate project matches', () => {
  const h = host('remote', 0); h.projects.push({ id: 'other', repository: input.repository });
  assert.equal(choosePlacement(input, prefs, [h], 'local', 1000).status, 'unavailable');
});

 test('remote worktrees require the sending server capability, not the destination capability', () => {
  const worktree = { ...input, isolation: 'worktree' };
  const remote = host('remote', 0, { remoteDelegatedWorktrees: true });
  assert.equal(choosePlacement(worktree, prefs, [host('local', .99), remote], 'local', 1000).status, 'unavailable');
  const result = choosePlacement(worktree, prefs, [host('local', .99, { remoteDelegatedWorktrees: true }), remote], 'local', 1000);
  assert.equal(result.target?.environmentId, 'remote');
  assert.equal(result.isolation, 'worktree');
});
