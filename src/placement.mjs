import { chooseLoadBalancedEnvironment } from '../vendor/load-balancing.ts';

export const DEFAULT_SCORING_CONFIG = {
  minFreeCpus: 0.5,
  minFreeMemMb: 1024,
  maxQueueAgeS: 180,
  nicelyMaxAgeMs: 30_000,
  warnPressureFactor: 0.8,
  retryAfterSeconds: 120,
};

export function evaluateNicelyCandidate(nicely, weight, pending, now, cfg = DEFAULT_SCORING_CONFIG) {
  if (!nicely) return { eligible: false, score: 0, reason: 'nicely telemetry unavailable' };
  const ts = nicely.receivedAt ?? nicely.ts_ms ?? 0;
  if (now - ts > cfg.nicelyMaxAgeMs || ts > now + 5_000) {
    return { eligible: false, score: 0, reason: 'nicely reading stale or clock-skewed' };
  }
  if (nicely.mem_backstop) {
    return { eligible: false, score: 0, reason: 'host in nicely memory backstop' };
  }
  if (nicely.mem_pressure === 'critical') {
    return { eligible: false, score: 0, reason: 'host under critical memory pressure' };
  }
  if ((nicely.queue_oldest_age_s ?? 0) >= cfg.maxQueueAgeS) {
    return { eligible: false, score: 0, reason: `host nicely queue wait >= ${cfg.maxQueueAgeS}s` };
  }
  if (nicely.cpus_pool <= 0 || nicely.mem_budget_mb <= 0) {
    return { eligible: false, score: 0, reason: 'host nicely CPU or memory budget exhausted' };
  }

  const pendingCpus = pending?.cpus ?? 0;
  const pendingMemMb = pending?.memMb ?? 0;
  const projectedFreeCpus = Math.max(0, nicely.cpus_pool - nicely.cpus_used - pendingCpus);
  const budgetHeadroomMb = Math.max(0, nicely.mem_budget_mb - nicely.mem_reserved_mb);
  const projectedFreeMemMb = Math.max(0, Math.min(nicely.mem_avail_mb, budgetHeadroomMb) - pendingMemMb);

  const metrics = {
    projectedFreeCpus: Number(projectedFreeCpus.toFixed(2)),
    projectedFreeMemMb: Math.round(projectedFreeMemMb),
    pendingCpus: Number(pendingCpus.toFixed(2)),
    pendingMemMb: Math.round(pendingMemMb),
    pendingCount: pending?.count ?? 0,
  };

  if (projectedFreeCpus < cfg.minFreeCpus || projectedFreeMemMb < cfg.minFreeMemMb) {
    return {
      eligible: false,
      score: 0,
      ...metrics,
      reason: 'projected free CPU or memory below minimum headroom after active load and pending reservations',
    };
  }

  const memShare = Math.min(1, projectedFreeMemMb / nicely.mem_budget_mb);
  const queueFactor = 1 / (1 + 0.5 * (nicely.queued ?? 0) + (nicely.queue_oldest_age_s ?? 0) / 60);
  const pressureFactor = nicely.mem_pressure === 'warn' ? cfg.warnPressureFactor : 1.0;
  const score = Number((weight * projectedFreeCpus * memShare * queueFactor * pressureFactor).toFixed(3));
  return {
    eligible: score > 0,
    score,
    ...metrics,
    memShare: Number(memShare.toFixed(3)),
    queueFactor: Number(queueFactor.toFixed(3)),
    pressureFactor,
    reason: null,
  };
}

function evaluateT3FallbackCandidate(host, weight, pending, now, cfg = DEFAULT_SCORING_CONFIG) {
  if (chooseLoadBalancedEnvironment([{ ...host, weight }], now) === null) {
    return { eligible: false, score: 0, reason: 'resource reading stale, unavailable, or over T3 CPU/memory thresholds' };
  }
  const r = host.resources;
  const pendingCpus = pending?.cpus ?? 0;
  const pendingMemMb = pending?.memMb ?? 0;
  const totalMemMb = r.totalMemoryBytes / 1048576;
  const availMemMb = r.availableMemoryBytes / 1048576;
  const projectedFreeCpus = Math.max(0, r.cpuCount * (1 - r.cpuUtilization) - pendingCpus);
  const projectedFreeMemMb = Math.max(0, availMemMb - pendingMemMb);
  const metrics = {
    projectedFreeCpus: Number(projectedFreeCpus.toFixed(2)),
    projectedFreeMemMb: Math.round(projectedFreeMemMb),
    pendingCpus: Number(pendingCpus.toFixed(2)),
    pendingMemMb: Math.round(pendingMemMb),
    pendingCount: pending?.count ?? 0,
  };
  if (projectedFreeCpus < cfg.minFreeCpus || projectedFreeMemMb < cfg.minFreeMemMb) {
    return {
      eligible: false,
      score: 0,
      ...metrics,
      reason: 'projected free CPU or memory below minimum headroom after active load and pending reservations',
    };
  }
  const memShare = Math.min(1, projectedFreeMemMb / Math.max(1, totalMemMb));
  const score = Number((weight * projectedFreeCpus * memShare).toFixed(3));
  return { eligible: score > 0, score, ...metrics, memShare: Number(memShare.toFixed(3)), reason: null };
}

export function choosePlacement(input, preferences, hosts, localId, now = Date.now(), options = {}) {
  if (!preferences.loadBalancingEnabled) {
    return { status: 'disabled', reason: 'T3 automatic load balancing is disabled in the saved client preferences.' };
  }
  const cfg = { ...DEFAULT_SCORING_CONFIG, ...(options.scoringConfig ?? {}) };
  const pendingMap = options.pendingDemandByHost instanceof Map ? options.pendingDemandByHost : new Map();
  const dispatchMode = input.dispatchMode ?? 'delegate_task';
  const hostAffinity = input.hostAffinity ?? 'any';
  const remoteWorktreesSupported = hosts.some(host => host.environmentId === localId && !host.error && host.remoteDelegatedWorktrees === true);
  const useProjectedScorer = hosts.some(host => host.nicely != null) || pendingMap.size > 0;

  const candidates = hosts.map(host => {
    const weight = preferences.loadBalancingWeights[host.environmentId] ?? 50;
    const projects = host.projects?.filter(p => p.repository === input.repository) ?? [];
    const project = projects.length === 1 ? projects[0] : null;
    const provider = host.providers?.find(p => p.instanceId === input.providerInstanceId);
    const enabled = project && (host.projectOverrides?.[project.id]?.providerInstances?.[input.providerInstanceId]?.enabled ?? provider?.enabled);
    const pending = pendingMap.get(host.environmentId) ?? { cpus: 0, memMb: 0, count: 0 };

    let reason = host.error;
    if (!reason && hostAffinity === 'local' && host.environmentId !== localId) reason = 'host affinity restricted to local host';
    if (!reason && weight === 0) reason = 'manual-only weight';
    if (!reason && !project) reason = projects.length > 1 ? 'ambiguous project matches' : 'repository not registered';
    if (!reason && (!provider || !enabled || !provider.installed || provider.status === 'error' || provider.auth === 'unauthenticated' || provider.availability === 'unavailable')) {
      reason = 'provider not eligible';
    }
    if (!reason && !provider.models.includes(input.model)) reason = 'requested model not advertised';
    if (!reason && input.isolation === 'worktree' && host.environmentId !== localId && dispatchMode !== 'sub_coordinator' && !remoteWorktreesSupported) {
      reason = 'sending T3 server does not advertise remote worktree delegation';
    }

    if (reason) {
      return {
        ...host, project, weight, eligible: false, reason,
        loadSource: host.nicely ? 'nicely' : 't3',
        score: null, headroom: null, pending,
      };
    }

    if (useProjectedScorer) {
      const loadSource = host.nicely ? 'nicely' : 't3_fallback';
      const evalResult = host.nicely
        ? evaluateNicelyCandidate(host.nicely, weight, pending, now, cfg)
        : evaluateT3FallbackCandidate(host, weight, pending, now, cfg);
      return {
        ...host, project, weight,
        eligible: evalResult.eligible,
        reason: evalResult.reason,
        loadSource,
        score: evalResult.score,
        headroom: evalResult,
        pending,
      };
    }

    const eligible = chooseLoadBalancedEnvironment([{ ...host, weight }], now) !== null;
    return {
      ...host, project, weight, eligible,
      reason: eligible ? null : 'resource reading stale, unavailable, or over T3 CPU/memory thresholds',
      loadSource: 't3',
      score: null, headroom: null, pending: { cpus: 0, memMb: 0, count: 0 },
    };
  });

  let selectedId = null;
  if (useProjectedScorer) {
    let bestScore = 0;
    for (const c of candidates) {
      if (c.eligible && c.score > bestScore) {
        bestScore = c.score;
        selectedId = c.environmentId;
      }
    }
  } else {
    selectedId = chooseLoadBalancedEnvironment(candidates.filter(c => c.eligible), now);
  }

  const selected = candidates.find(c => c.environmentId === selectedId);
  const diagnostics = candidates.map(c => ({
    environmentId: c.environmentId,
    label: c.label,
    weight: c.weight,
    eligible: c.eligible,
    reason: c.reason,
    loadSource: c.loadSource,
    ...(c.score !== null ? { score: c.score } : {}),
    ...(c.headroom ? {
      projectedFreeCpus: c.headroom.projectedFreeCpus ?? null,
      projectedFreeMemMb: c.headroom.projectedFreeMemMb ?? null,
      pendingCpus: c.headroom.pendingCpus ?? c.pending.cpus,
      pendingMemMb: c.headroom.pendingMemMb ?? c.pending.memMb,
      pendingCount: c.headroom.pendingCount ?? c.pending.count,
    } : {}),
    resources: c.resources ?? null,
    ...(c.nicely ? { nicely: c.nicely } : {}),
  }));

  if (!selected) {
    const capacityBlocked = candidates.some(c =>
      c.reason && /backstop|pressure|queue wait|budget exhausted|minimum headroom|over T3 CPU/.test(c.reason)
    );
    return {
      status: 'unavailable',
      reason: 'No eligible host. Defer the launch; do not silently fall back locally.',
      ...(capacityBlocked ? { retryAfterSeconds: cfg.retryAfterSeconds } : {}),
      candidates: diagnostics,
    };
  }

  const dispatchVia = (input.isolation === 'worktree' && selectedId !== localId && dispatchMode === 'sub_coordinator')
    ? 'sub_coordinator'
    : 'delegate_task';

  return {
    status: 'selected',
    target: {
      environmentId: selectedId,
      projectId: selected.project.id,
      providerInstanceId: input.providerInstanceId,
      model: input.model,
    },
    isolation: input.isolation,
    dispatchVia,
    loadSource: selected.loadSource,
    label: selected.label,
    selectedAt: now,
    expiresAt: now + 15000,
    limitation: useProjectedScorer
      ? 'Soft dispatch reservations hold estimated pending CPU/MB until TTL decay or nicely reports the threadId in active_threads. Call confirm_delegate_placement after launch.'
      : 'A placement recommendation is not a capacity reservation. Re-query immediately before delegation. Shared isolation uses the existing checkout.',
    candidates: diagnostics,
  };
}
