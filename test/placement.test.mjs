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

const nicely = (overrides = {}) => ({
  ts_ms: 1000,
  receivedAt: 1000,
  cpus_nominal: 24,
  cpus_pool: 21,
  cpus_used: 0,
  mem_budget_mb: 23873,
  mem_reserved_mb: 0,
  mem_avail_mb: 20500,
  mem_pressure: 'psi 0.01%',
  mem_backstop: false,
  running: 0,
  queued: 0,
  queue_oldest_age_s: 0,
  active_threads: [],
  ...overrides,
});

test('nicely hard gates exclude mem_backstop, critical pressure, and long queue waits, flipping to healthy peer', () => {
  const eqPrefs = { loadBalancingEnabled: true, loadBalancingWeights: { orchestra: 50, tkol: 50 } };
  const tkol = host('tkol', 0.2, { nicely: nicely({ cpus_nominal: 14, cpus_pool: 10, mem_budget_mb: 27648, mem_avail_mb: 7900, mem_pressure: 'warn' }) });

  for (const bad of [
    { mem_backstop: true },
    { mem_pressure: 'critical' },
    { queue_oldest_age_s: 200 },
  ]) {
    const orchestra = host('orchestra', 0.5, { nicely: nicely(bad) });
    const res = choosePlacement(input, eqPrefs, [orchestra, tkol], 'orchestra', 1000);
    assert.equal(res.status, 'selected');
    assert.equal(res.target.environmentId, 'tkol');
    assert.equal(res.loadSource, 'nicely');
  }
});

test('hostAffinity local restricts placement to local host; sub_coordinator dispatchMode enables remote worktrees', () => {
  const eqPrefs = { loadBalancingEnabled: true, loadBalancingWeights: { orchestra: 50, tkol: 50 } };
  const orchestra = host('orchestra', 0.5, { nicely: nicely({ mem_backstop: true }) });
  const tkol = host('tkol', 0.2, { nicely: nicely({ cpus_nominal: 14, cpus_pool: 10, mem_budget_mb: 27648, mem_avail_mb: 9600, mem_pressure: 'normal' }) });

  // Local affinity prevents spilling to tkol even when orchestra is in backstop.
  const localOnly = choosePlacement({ ...input, hostAffinity: 'local' }, eqPrefs, [orchestra, tkol], 'orchestra', 1000);
  assert.equal(localOnly.status, 'unavailable');
  assert.equal(localOnly.retryAfterSeconds, 120);

  // sub_coordinator dispatchMode unlocks remote worktree placement without T3 remoteDelegatedWorktrees capability.
  const bridged = choosePlacement({ ...input, isolation: 'worktree', dispatchMode: 'sub_coordinator' }, eqPrefs, [orchestra, tkol], 'orchestra', 1000);
  assert.equal(bridged.status, 'selected');
  assert.equal(bridged.target.environmentId, 'tkol');
  assert.equal(bridged.dispatchVia, 'sub_coordinator');
});

test('Monday 12/7 Wave 1 burst replay: 10 builds in 22s split 7 orchestra / 3 tkol under pending CPU/MB reservations, then defer when full', () => {
  const eqPrefs = { loadBalancingEnabled: true, loadBalancingWeights: { orchestra: 50, tkol: 50 } };
  const orchestra = host('orchestra', 0.06, { nicely: nicely({ cpus_nominal: 24, cpus_pool: 21, mem_budget_mb: 23873, mem_avail_mb: 20500 }) });
  const tkol = host('tkol', 0.18, { nicely: nicely({ cpus_nominal: 14, cpus_pool: 10, mem_budget_mb: 27648, mem_avail_mb: 9675, mem_pressure: 'normal' }) });

  const pending = new Map();
  const picks = [];
  for (let i = 0; i < 10; i++) {
    const res = choosePlacement(
      { ...input, isolation: 'worktree', dispatchMode: 'sub_coordinator' },
      eqPrefs,
      [orchestra, tkol],
      'orchestra',
      1000 + i * 2000,
      { pendingDemandByHost: pending },
    );
    assert.equal(res.status, 'selected', `slice ${i + 1} should be selected`);
    const envId = res.target.environmentId;
    picks.push(envId);
    const cur = pending.get(envId) ?? { cpus: 0, memMb: 0, count: 0 };
    pending.set(envId, { cpus: cur.cpus + 2.5, memMb: cur.memMb + 3072, count: cur.count + 1 });
  }

  const orchCount = picks.filter(p => p === 'orchestra').length;
  const tkolCount = picks.filter(p => p === 'tkol').length;
  assert.equal(orchCount, 7);
  assert.equal(tkolCount, 3);
  assert.equal(picks[0], 'orchestra');
  assert.ok(picks.includes('tkol'));

  // 11th slice after both hosts' projected memory is exhausted must defer with retryAfterSeconds.
  const overflow = choosePlacement(
    { ...input, isolation: 'worktree', dispatchMode: 'sub_coordinator' },
    eqPrefs,
    [orchestra, tkol],
    'orchestra',
    25_000,
    { pendingDemandByHost: pending },
  );
  assert.equal(overflow.status, 'unavailable');
  assert.equal(overflow.retryAfterSeconds, 120);
});
