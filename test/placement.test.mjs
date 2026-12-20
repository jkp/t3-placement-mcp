import { test } from 'node:test';
import assert from 'node:assert/strict';
import { choosePlacement, choosePlacementLadder, evaluateNicelyCandidate, DEFAULT_SCORING_CONFIG } from '../src/placement.mjs';
import { resolveRungs } from '../src/ladders.mjs';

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
  ]) {
    const res = choosePlacement(input, prefs, [host('remote', 0, extra)], 'local', 1000);
    assert.equal(res.status, 'unavailable', JSON.stringify(extra));
    // Non-capacity exclusions (including stale readings) must not claim capacity-based retryAfterSeconds.
    assert.equal(res.retryAfterSeconds, undefined, JSON.stringify(extra));
  }
});

test('a provider whose quota window is exhausted and not yet reset is skipped; reset, scoped-elsewhere and under-quota windows are not', () => {
  const reset = new Date(5000).toISOString();
  const cases = [
    { windows: [{ id: 'primary', usedPercent: 100, resetsAt: reset }], now: 1000, selected: false },
    { windows: [{ id: 'primary', usedPercent: 100, resetsAt: reset }], now: 5000, selected: true },
    { windows: [{ id: 'primary', usedPercent: 99, resetsAt: reset }], now: 1000, selected: true },
    { windows: [{ id: 'primary', usedPercent: 100 }], now: 1000, selected: false },
    { windows: [{ id: 'primary', usedPercent: 100, resetsAt: reset, modelIds: ['other'] }], now: 1000, selected: true },
    { windows: [{ id: 'primary', usedPercent: 100, resetsAt: reset, modelIds: ['opus'] }], now: 1000, selected: false },
    { windows: [{ id: 'seven_day_fable', usedPercent: 100, resetsAt: reset }], now: 1000, selected: true },
    { windows: [{ id: 'seven_day_opus', usedPercent: 100, resetsAt: reset }], now: 1000, selected: false },
  ];
  for (const { windows, now, selected } of cases) {
    const providers = [{ ...host('remote', 0).providers[0], driver: 'claudeAgent', usageLimits: { windows } }];
    const res = choosePlacement(input, prefs, [host('remote', 0, { providers, receivedAt: now, resources: { ...host('remote', 0).resources, sampledAt: now } })], 'local', now);
    assert.equal(res.status === 'selected', selected, JSON.stringify({ windows, now }));
    if (!selected) assert.match(res.candidates[0].reason, /^quota exhausted until /);
  }
});

test('a ladder returns the first rung with an eligible host, with its effort, and says why earlier rungs were passed over', () => {
  const provider = (instanceId, extra = {}) => ({ ...host('remote', 0).providers[0], instanceId, driver: instanceId, models: ['m'], ...extra });
  const exhausted = { usageLimits: { windows: [{ id: 'primary', usedPercent: 100, resetsAt: new Date(9e12).toISOString() }] } };
  const hosts = [host('remote', 0, { providers: [provider('codex', exhausted), provider('claudeAgent'), provider('antigravity')] })];
  const ladder = ['codex:m:high', 'claudeAgent:m:medium', 'antigravity:m'];
  const run = extra => {
    const { rungs, skipped } = resolveRungs({ ...input, providerInstanceId: undefined, model: undefined, ladder, ...extra }, {});
    return choosePlacementLadder(input, rungs, skipped, prefs, hosts, 'local', 1000);
  };

  const first = run({});
  assert.equal(first.status, 'selected');
  assert.deepEqual([first.target.providerInstanceId, first.target.model, first.target.effort], ['claudeAgent', 'm', 'medium']);
  assert.match(first.skipped[0].reason, /quota exhausted until/);
  assert.equal(first.skipped[0].rung, 'codex:m:high');

  const second = run({ exclude: ['claudeAgent:m:low'], excludeFamilies: ['codex'] });
  assert.deepEqual([second.target.providerInstanceId, second.target.effort], ['antigravity', undefined]);
  assert.deepEqual(second.skipped.map(s => s.rung), ['codex:m:high', 'claudeAgent:m:medium']);

  const none = run({ exclude: ['claudeAgent:m', 'antigravity:m'] });
  assert.equal(none.status, 'unavailable');
  assert.equal(none.skipped.length, 3);

  const single = resolveRungs(input, {});
  assert.deepEqual(single.rungs.map(r => [r.providerInstanceId, r.model]), [[input.providerInstanceId, input.model]]);
});

test('remote worktree selects a healthy remote host without any sender capability flag', () => {
  const result = choosePlacement({ ...input, isolation: 'worktree' }, prefs, [host('local', .99), host('remote', 0)], 'local', 1000);
  assert.equal(result.status, 'selected', result.candidates.find(c => c.environmentId === 'remote')?.reason);
  assert.equal(result.target?.environmentId, 'remote');
  assert.equal(result.isolation, 'worktree');
  assert.equal(result.dispatchVia, 'delegate_task');
});

test('rejects ambiguous duplicate project matches, for worktrees too', () => {
  const h = host('remote', 0); h.projects.push({ id: 'other', repository: input.repository });
  for (const isolation of ['shared', 'worktree']) {
    const res = choosePlacement({ ...input, isolation }, prefs, [h], 'local', 1000);
    assert.equal(res.status, 'unavailable', isolation);
    assert.equal(res.candidates[0].reason, 'ambiguous project matches', isolation);
  }
});

const nicely = (overrides = {}) => ({
  ts_ms: 1000,
  receivedAt: 1000,
  cpus_nominal: 24,
  cpus_pool: 21,
  cpus_used: 0,
  cores_busy: 1.5,
  mem_budget_mb: 23873,
  mem_reserved_mb: 0,
  mem_avail_mb: 20500,
  mem_pressure: 'psi 0.01%',
  mem_backstop: false,
  running: 0,
  queued: 0,
  queue_oldest_age_s: 0,
  psi_cpu_pct: 0.5,
  active_threads: [],
  ...overrides,
});

test('nicely hard gates exclude mem_backstop, critical pressure (macOS and Linux PSI), CPU PSI, ungoverned CPU pegging, and long queue waits', () => {
  const eqPrefs = { loadBalancingEnabled: true, loadBalancingWeights: { orchestra: 50, tkol: 50 } };
  const tkol = host('tkol', 0.2, { nicelyConfigured: true, nicely: nicely({ cpus_nominal: 14, cpus_pool: 10, cores_busy: 2, mem_budget_mb: 27648, mem_avail_mb: 7900, mem_pressure: 'warn' }) });

  for (const bad of [
    { mem_backstop: true },
    { mem_pressure: 'critical' },
    { mem_pressure: 'psi 35%' }, // Linux critical memory PSI
    { psi_cpu_pct: 60 }, // Critical CPU PSI
    { cpus_nominal: 24, cpus_pool: 12, cpus_used: 0, cores_busy: 23.8 }, // Pegged by ungoverned outside processes
    { queue_oldest_age_s: 200 },
  ]) {
    const orchestra = host('orchestra', 0.5, { nicelyConfigured: true, nicely: nicely(bad) });
    const res = choosePlacement(input, eqPrefs, [orchestra, tkol], 'orchestra', 1000);
    assert.equal(res.status, 'selected', JSON.stringify(bad));
    assert.equal(res.target.environmentId, 'tkol', JSON.stringify(bad));
    assert.equal(res.loadSource, 'nicely');
  }
});

test('Linux warn memory PSI penalizes host score compared to healthy peer', () => {
  const healthy = evaluateNicelyCandidate(nicely({ mem_pressure: 'psi 0.5%' }), 50, null, 1000);
  const warned = evaluateNicelyCandidate(nicely({ mem_pressure: 'psi 10%' }), 50, null, 1000);
  assert.equal(healthy.eligible, true);
  assert.equal(warned.eligible, true);
  assert.ok(warned.score < healthy.score);
});

test('future clock-skewed remote ts_ms is rejected even when receivedAt is current', () => {
  const skewed = evaluateNicelyCandidate(nicely({ ts_ms: 20_000, receivedAt: 1000 }), 50, null, 1000);
  assert.equal(skewed.eligible, false);
  assert.equal(skewed.capacityBlocked, false);
});

test('minimum headroom gate enforces requested workload size (1.5 GB free rejects build but accepts light)', () => {
  const eqPrefs = { loadBalancingEnabled: true, loadBalancingWeights: { tkol: 50 } };
  const tightHost = host('tkol', 0.2, {
    nicelyConfigured: true,
    nicely: nicely({ cpus_nominal: 14, cpus_pool: 10, cores_busy: 2, mem_budget_mb: 27648, mem_avail_mb: 1536, mem_pressure: 'normal' }),
  });

  const buildRes = choosePlacement({ ...input, isolation: 'worktree', workload: 'build' }, eqPrefs, [tightHost], 'tkol', 1000);
  assert.equal(buildRes.status, 'unavailable');
  assert.ok(buildRes.retryAfterSeconds > 0);

  const lightRes = choosePlacement({ ...input, isolation: 'shared', workload: 'light' }, eqPrefs, [tightHost], 'tkol', 1000);
  assert.equal(lightRes.status, 'selected');
  assert.equal(lightRes.target.environmentId, 'tkol');
});

test('t3_fallback surfaces nicelyError and never outscores an eligible healthy nicely peer', () => {
  const eqPrefs = { loadBalancingEnabled: true, loadBalancingWeights: { orchestra: 50, tkol: 50 } };
  const orchestraFallback = host('orchestra', 0.05, {
    nicelyConfigured: true,
    nicely: null,
    nicelyError: 'Nicely status failed: HTTP 503',
    resources: { sampledAt: 1000, cpuUtilization: 0.05, cpuCount: 24, availableMemoryBytes: 24e9, totalMemoryBytes: 32e9 },
  });
  const tkolHealthy = host('tkol', 0.3, {
    nicelyConfigured: true,
    nicely: nicely({ cpus_nominal: 14, cpus_pool: 10, cores_busy: 3, mem_budget_mb: 27648, mem_avail_mb: 8000, mem_pressure: 'normal' }),
  });

  const res = choosePlacement({ ...input, isolation: 'worktree' }, eqPrefs, [orchestraFallback, tkolHealthy], 'orchestra', 1000);
  assert.equal(res.status, 'selected');
  assert.equal(res.target.environmentId, 'tkol');
  const orchDiag = res.candidates.find(c => c.environmentId === 'orchestra');
  assert.equal(orchDiag.nicelyError, 'Nicely status failed: HTTP 503');
  assert.equal(orchDiag.loadSource, 't3_fallback');
});

test('hostAffinity local evaluates relative to senderEnvironmentId and defaults to localId', () => {
  const eqPrefs = { loadBalancingEnabled: true, loadBalancingWeights: { orchestra: 50, tkol: 50 } };
  const orchestra = host('orchestra', 0.5, { nicelyConfigured: true, nicely: nicely({ mem_backstop: true }) });
  const tkol = host('tkol', 0.2, { nicelyConfigured: true, nicely: nicely({ cpus_nominal: 14, cpus_pool: 10, cores_busy: 2, mem_budget_mb: 27648, mem_avail_mb: 9600, mem_pressure: 'normal' }) });

  // Server runs on tkol (localId='tkol'), but caller is a coordinator on orchestra (senderEnvironmentId='orchestra').
  const localOnly = choosePlacement(
    { ...input, hostAffinity: 'local', senderEnvironmentId: 'orchestra' },
    eqPrefs,
    [orchestra, tkol],
    'tkol',
    1000,
  );
  assert.equal(localOnly.status, 'unavailable');
  assert.ok(localOnly.retryAfterSeconds > 0);

  // Without hostAffinity='local', calling from orchestra lands on healthy remote tkol via native delegate_task.
  const remote = choosePlacement(
    { ...input, isolation: 'worktree', senderEnvironmentId: 'orchestra' },
    eqPrefs,
    [orchestra, tkol],
    'tkol',
    1000,
  );
  assert.equal(remote.status, 'selected');
  assert.equal(remote.target.environmentId, 'tkol');
  assert.equal(remote.dispatchVia, 'delegate_task');

  // Omitting senderEnvironmentId defaults to localId ('tkol'), so hostAffinity='local' picks tkol over higher-scoring orchestra.
  const orchestraHealthy = host('orchestra', 0.05, { nicelyConfigured: true, nicely: nicely({ cpus_nominal: 24, cpus_pool: 21, cores_busy: 1, mem_budget_mb: 23873, mem_avail_mb: 20000 }) });
  const defaultLocal = choosePlacement(
    { ...input, isolation: 'worktree', hostAffinity: 'local' },
    eqPrefs,
    [orchestraHealthy, tkol],
    'tkol',
    1000,
  );
  assert.equal(defaultLocal.status, 'selected');
  assert.equal(defaultLocal.target.environmentId, 'tkol');
  assert.equal(defaultLocal.dispatchVia, 'delegate_task');
});

test('burst replay splits builds across both hosts without overcommitting capacity, then defers when full', () => {
  const eqPrefs = { loadBalancingEnabled: true, loadBalancingWeights: { orchestra: 50, tkol: 50 } };
  const orchAvailMem = 20500;
  const tkolAvailMem = 9675;
  const orchestra = host('orchestra', 0.06, { nicelyConfigured: true, nicely: nicely({ cpus_nominal: 24, cpus_pool: 21, cores_busy: 1.5, mem_budget_mb: 23873, mem_avail_mb: orchAvailMem }) });
  const tkol = host('tkol', 0.18, { nicelyConfigured: true, nicely: nicely({ cpus_nominal: 14, cpus_pool: 10, cores_busy: 2, mem_budget_mb: 27648, mem_avail_mb: tkolAvailMem, mem_pressure: 'normal' }) });

  const pending = new Map();
  const picks = [];
  let deferred = null;
  for (let i = 0; i < 20; i++) {
    const res = choosePlacement(
      { ...input, isolation: 'worktree' },
      eqPrefs,
      [orchestra, tkol],
      'orchestra',
      1000 + i * 1000,
      { pendingDemandByHost: pending },
    );
    if (res.status === 'unavailable') {
      deferred = res;
      break;
    }
    assert.equal(res.status, 'selected');
    const envId = res.target.environmentId;
    picks.push(envId);
    const cur = pending.get(envId) ?? { cpus: 0, memMb: 0, count: 0 };
    pending.set(envId, { cpus: cur.cpus + 2.5, memMb: cur.memMb + 3072, count: cur.count + 1 });
  }

  // Behavioral invariants: both hosts share load, neither exceeds its available memory, and overflow defers.
  assert.ok(picks.includes('orchestra'));
  assert.ok(picks.includes('tkol'));
  assert.ok((pending.get('orchestra')?.memMb ?? 0) <= orchAvailMem);
  assert.ok((pending.get('tkol')?.memMb ?? 0) <= tkolAvailMem);
  assert.ok(deferred, 'burst should eventually defer once projected headroom is exhausted');
  assert.ok(deferred.retryAfterSeconds > 0);
});

test('localPreferenceFactor keeps work on the calling host on ties and close calls, but still spills when remote has clearly more headroom', () => {
  const eqPrefs = { loadBalancingEnabled: true, loadBalancingWeights: { tkol: 50, orchestra: 50 } };
  // Close call: orchestra raw score is ~15% higher than tkol (within default 1.25x local margin).
  const tkolClose = host('tkol', 0.2, { nicelyConfigured: true, nicely: nicely({ cpus_nominal: 14, cpus_pool: 10, cores_busy: 0, mem_budget_mb: 20000, mem_avail_mb: 16000, mem_pressure: 'normal' }) });
  const orchClose = host('orchestra', 0.2, { nicelyConfigured: true, nicely: nicely({ cpus_nominal: 14, cpus_pool: 11.5, cores_busy: 0, mem_budget_mb: 20000, mem_avail_mb: 16000, mem_pressure: 'psi 0.00%' }) });

  const stayLocal = choosePlacement(
    { ...input, isolation: 'worktree', senderEnvironmentId: 'tkol' },
    eqPrefs,
    [tkolClose, orchClose],
    'tkol',
    1000,
  );
  assert.equal(stayLocal.status, 'selected');
  assert.equal(stayLocal.target.environmentId, 'tkol');
  assert.equal(stayLocal.dispatchVia, 'delegate_task');
  const tkolDiag = stayLocal.candidates.find(c => c.environmentId === 'tkol');
  assert.ok(tkolDiag.effectiveScore > tkolDiag.score);

  // Clear gap: orchestra has >3x tkol's headroom -> spills to orchestra even with 1.25x local margin.
  const orchWide = host('orchestra', 0.05, { nicelyConfigured: true, nicely: nicely({ cpus_nominal: 24, cpus_pool: 24, cores_busy: 0, mem_budget_mb: 24000, mem_avail_mb: 24000, mem_pressure: 'psi 0.00%' }) });
  const spillRemote = choosePlacement(
    { ...input, isolation: 'worktree', senderEnvironmentId: 'tkol' },
    eqPrefs,
    [tkolClose, orchWide],
    'tkol',
    1000,
  );
  assert.equal(spillRemote.status, 'selected');
  assert.equal(spillRemote.target.environmentId, 'orchestra');
  assert.equal(spillRemote.dispatchVia, 'delegate_task');
  assert.equal(spillRemote.singleHostRepo, false);
});

test('singleHostRepo is true when only one configured host has the repository registered', () => {
  // Shared work cannot use the repo-less host, so tkol is the only candidate.
  const eqPrefs = { loadBalancingEnabled: true, loadBalancingWeights: { tkol: 50, orchestra: 50 } };
  const tkolFull = host('tkol', 0.9, { nicelyConfigured: true, nicely: nicely({ cpus_nominal: 14, cpus_pool: 7, cpus_used: 7, cores_busy: 14, mem_budget_mb: 27648, mem_avail_mb: 9000, mem_pressure: 'normal' }) });
  const orchNoRepo = host('orchestra', 0.1, { projects: [], nicelyConfigured: true, nicely: nicely() });

  const unavail = choosePlacement(input, eqPrefs, [tkolFull, orchNoRepo], 'tkol', 1000);
  assert.equal(unavail.status, 'unavailable');
  assert.equal(unavail.singleHostRepo, true);
  assert.ok(unavail.retryAfterSeconds > 0);

  const tkolFree = host('tkol', 0.1, { nicelyConfigured: true, nicely: nicely({ cpus_nominal: 14, cpus_pool: 12, cpus_used: 0, cores_busy: 1, mem_budget_mb: 27648, mem_avail_mb: 12000, mem_pressure: 'normal' }) });
  const avail = choosePlacement(input, eqPrefs, [tkolFree, orchNoRepo], 'tkol', 1000);
  assert.equal(avail.target.environmentId, 'tkol');
  assert.equal(avail.singleHostRepo, true);
});

test('never selects a host the sender cannot reach, even when it scores best', () => {
  const hosts = [host('tkol', 0, { reachableFrom: ['tkol'] }), host('orchestra', .9)];
  const fromWorker = choosePlacement({ ...input, senderEnvironmentId: 'orchestra' }, prefs, hosts, 'tkol', 1000);
  assert.notEqual(fromWorker.target?.environmentId, 'tkol');
  assert.equal(fromWorker.candidates.find(c => c.environmentId === 'tkol').eligible, false);
  assert.equal(choosePlacement({ ...input, senderEnvironmentId: 'tkol' }, prefs, hosts, 'tkol', 1000).target.environmentId, 'tkol');
});

test('by default a worktree may go to a host without the repository (cold), competing purely on load, under every scorer', () => {
  const eqPrefs = { loadBalancingEnabled: true, loadBalancingWeights: { warm: 50, cold: 50 } };
  const wt = { ...input, isolation: 'worktree' };
  const resources = (cpus, busy) => ({ sampledAt: 1000, cpuUtilization: busy / cpus, cpuCount: cpus, availableMemoryBytes: 16e9, totalMemoryBytes: 32e9 });
  const scorers = {
    nicely: (cpus, busy) => ({ nicelyConfigured: true, nicely: nicely({ cpus_nominal: cpus, cpus_pool: cpus, cores_busy: busy, mem_budget_mb: 20000, mem_avail_mb: 16000 }) }),
    t3_fallback: (cpus, busy) => ({ nicelyConfigured: true, nicely: null, resources: resources(cpus, busy) }),
    t3: (cpus, busy) => ({ resources: resources(cpus, busy) }),
  };
  for (const [name, load] of Object.entries(scorers)) {
    const warm = (cpus, busy) => host('warm', busy / cpus, load(cpus, busy));
    const cold = (cpus, busy, extra = {}) => host('cold', busy / cpus, { ...load(cpus, busy), projects: [], ...extra });

    // The idler warm host (10.8 vs 9 free CPUs) wins, reuses its project and needs no clone.
    const warmIdler = choosePlacement(wt, eqPrefs, [warm(12, 1.2), cold(10, 1)], 'elsewhere', 1000);
    assert.equal(warmIdler.target?.environmentId, 'warm', name);
    assert.equal(warmIdler.target.projectId, 'warm-project', name);
    assert.equal(warmIdler.needsClone, false, name);
    assert.equal(warmIdler.clone, undefined, name);
    assert.deepEqual(warmIdler.candidates.map(c => [c.environmentId, c.needsClone]), [['warm', false], ['cold', true]], name);

    // Swap the loads and the cold host wins, with nothing deducted for the clone. Its target has no project and carries the clone steps.
    const idle = choosePlacement(wt, eqPrefs, [warm(10, 1), cold(12, 1.2)], 'elsewhere', 1000);
    assert.equal(idle.target?.environmentId, 'cold', name);
    assert.equal(idle.target.projectId, null, name);
    assert.equal(idle.needsClone, true, name);
    assert.equal(idle.singleHostRepo, true, name);
    assert.deepEqual(idle.clone, { repository: input.repository, remoteUrl: 'https://github.com/example/app.git', destinationPath: '~/Development/app', title: 'app' }, name);

    // A host-level cloneRoot places the clone there.
    const rooted = choosePlacement(wt, eqPrefs, [warm(10, 1), cold(12, 1.2, { cloneRoot: '/srv/src/' })], 'elsewhere', 1000);
    assert.equal(rooted.clone.destinationPath, '/srv/src/app', name);
  }
});

test('a cold host is ineligible with allowClone false, for shared or local work, when its host-level provider is disabled, and under quota or cooldown', () => {
  const wt = { ...input, isolation: 'worktree' };
  const cold = (extra = {}) => host('remote', 0, { projects: [], ...extra });
  const provider = host('remote', 0).providers[0];
  const exhausted = { driver: 'claudeAgent', usageLimits: { windows: [{ id: 'primary', usedPercent: 100, resetsAt: new Date(9e12).toISOString() }] } };
  const cooldowns = [{ providerInstanceId: 'claudeAgent', model: 'opus', environmentId: 'remote', reason: 'stuck', expiresAt: 9e12 }];
  for (const [call, reason] of [
    [() => choosePlacement({ ...wt, allowClone: false }, prefs, [cold()], 'local', 1000), /^repository not registered$/],
    [() => choosePlacement(input, prefs, [cold()], 'local', 1000), /^repository not registered$/],
    [() => choosePlacement({ ...wt, hostAffinity: 'local' }, prefs, [cold()], 'remote', 1000), /^repository not registered$/],
    [() => choosePlacement(wt, prefs, [cold({ providers: [{ ...provider, enabled: false }] })], 'local', 1000), /^provider not eligible$/],
    [() => choosePlacement(wt, prefs, [cold({ providers: [{ ...provider, ...exhausted }] })], 'local', 1000), /^quota exhausted until /],
    [() => choosePlacement(wt, prefs, [cold()], 'local', 1000, { cooldowns }), /^launch cooldown until /],
  ]) {
    const res = call();
    assert.equal(res.status, 'unavailable', String(reason));
    assert.match(res.candidates[0].reason, reason);
  }
  // A project-level override can only disable a registered project; with no project the host-level flag decides.
  const overridden = cold({ projectOverrides: { 'remote-project': { providerInstances: { claudeAgent: { enabled: false } } } } });
  assert.equal(choosePlacement(wt, prefs, [overridden], 'local', 1000).target?.projectId, null);
});

test('a failed worktree provisioning skips that host for worktrees of the repository until the window passes', () => {
  const wt = { ...input, isolation: 'worktree' };
  const hour = DEFAULT_SCORING_CONFIG.provisionFailureCooldownMs;
  const broken = provisionFailedAt => host('remote', 0, { projects: [{ id: 'remote-project', repository: input.repository, provisionFailedAt }] });
  const blocked = choosePlacement(wt, prefs, [host('local', .5), broken(1000 - hour + 1)], 'local', 1000);
  assert.equal(blocked.target?.environmentId, 'local');
  assert.match(blocked.candidates.find(c => c.environmentId === 'remote').reason, /^worktree provisioning failed at /);
  // A shared checkout needs no fetch, and once the window passes the host is retried.
  for (const [i, failedAt] of [[input, 1000 - hour + 1], [wt, 1000 - hour]]) {
    assert.equal(choosePlacement(i, prefs, [host('local', .5), broken(failedAt)], 'local', 1000).target?.environmentId, 'remote');
  }
  assert.equal(choosePlacement(wt, prefs, [broken(990)], 'local', 1000, { scoringConfig: { provisionFailureCooldownMs: 5 } }).target?.environmentId, 'remote');
});
