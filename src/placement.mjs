import { chooseLoadBalancedEnvironment } from '../vendor/load-balancing.ts';
import { DEFAULT_WORKLOAD_ESTIMATES } from './reservations.mjs';
import { activeCooldown } from './cooldowns.mjs';

export const DEFAULT_SCORING_CONFIG = {
  minFreeCpus: 0.5,
  minFreeMemMb: 1024,
  maxQueueAgeS: 180,
  nicelyMaxAgeMs: 30_000,
  warnPressureFactor: 0.8,
  cpuPsiWarnPct: 25,
  cpuPsiCriticalPct: 50,
  memPsiWarnPct: 5,
  memPsiCriticalPct: 20,
  t3FallbackPenalty: 0.5,
  localPreferenceFactor: 1.25,
  retryAfterSeconds: 120,
  provisionFailureCooldownMs: 60 * 60 * 1000,
};

export const DEFAULT_CLONE_ROOT = '~/Development';

export function parseMemPressure(raw, cfg = DEFAULT_SCORING_CONFIG) {
  if (!raw || typeof raw !== 'string') return { level: 'ok', factor: 1.0, reason: null };
  const trimmed = raw.trim().toLowerCase();
  if (trimmed === 'critical') {
    return { level: 'critical', factor: 0, reason: 'host under critical memory pressure' };
  }
  if (trimmed === 'warn') {
    return { level: 'warn', factor: cfg.warnPressureFactor, reason: null };
  }
  const psiMatch = /^psi\s+([\d.]+)%$/.exec(trimmed);
  if (psiMatch) {
    const pct = Number(psiMatch[1]);
    if (Number.isFinite(pct)) {
      if (pct >= cfg.memPsiCriticalPct) {
        return { level: 'critical', factor: 0, reason: `host under critical Linux memory PSI (${pct}%)` };
      }
      if (pct >= cfg.memPsiWarnPct) {
        return { level: 'warn', factor: cfg.warnPressureFactor, reason: null };
      }
    }
  }
  return { level: 'ok', factor: 1.0, reason: null };
}

export function evaluateNicelyCandidate(nicely, weight, pending, now, cfg = DEFAULT_SCORING_CONFIG, workloadEstimate = null) {
  if (!nicely) return { eligible: false, score: 0, capacityBlocked: false, reason: 'nicely telemetry unavailable' };

  const remoteTs = nicely.ts_ms;
  if (typeof remoteTs !== 'number' || !Number.isFinite(remoteTs) || now - remoteTs > cfg.nicelyMaxAgeMs || remoteTs > now + 5_000) {
    return { eligible: false, score: 0, capacityBlocked: false, reason: 'nicely reading stale or clock-skewed' };
  }
  if (typeof nicely.receivedAt === 'number' && now - nicely.receivedAt > cfg.nicelyMaxAgeMs) {
    return { eligible: false, score: 0, capacityBlocked: false, reason: 'nicely reading stale or clock-skewed' };
  }
  if (nicely.mem_backstop) {
    return { eligible: false, score: 0, capacityBlocked: true, reason: 'host in nicely memory backstop' };
  }

  const memPressure = parseMemPressure(nicely.mem_pressure, cfg);
  if (memPressure.level === 'critical') {
    return { eligible: false, score: 0, capacityBlocked: true, reason: memPressure.reason };
  }

  let cpuPsiFactor = 1.0;
  if (typeof nicely.psi_cpu_pct === 'number' && Number.isFinite(nicely.psi_cpu_pct)) {
    if (nicely.psi_cpu_pct >= cfg.cpuPsiCriticalPct) {
      return {
        eligible: false,
        score: 0,
        capacityBlocked: true,
        reason: `host under critical CPU PSI (${nicely.psi_cpu_pct}%)`,
      };
    }
    if (nicely.psi_cpu_pct >= cfg.cpuPsiWarnPct) {
      cpuPsiFactor = cfg.warnPressureFactor;
    }
  }

  if ((nicely.queue_oldest_age_s ?? 0) >= cfg.maxQueueAgeS) {
    return { eligible: false, score: 0, capacityBlocked: true, reason: `host nicely queue wait >= ${cfg.maxQueueAgeS}s` };
  }
  if (nicely.cpus_pool <= 0 || nicely.mem_budget_mb <= 0) {
    return { eligible: false, score: 0, capacityBlocked: true, reason: 'host nicely CPU or memory budget exhausted' };
  }

  const pendingCpus = pending?.cpus ?? 0;
  const pendingMemMb = pending?.memMb ?? 0;
  const governedFreeCpus = Math.max(0, nicely.cpus_pool - nicely.cpus_used);
  const hostFreeCpus = typeof nicely.cores_busy === 'number' && Number.isFinite(nicely.cores_busy)
    ? Math.max(0, nicely.cpus_nominal - nicely.cores_busy)
    : governedFreeCpus;
  const rawFreeCpus = Math.min(governedFreeCpus, hostFreeCpus);
  const projectedFreeCpus = Math.max(0, rawFreeCpus - pendingCpus);

  const budgetHeadroomMb = Math.max(0, nicely.mem_budget_mb - nicely.mem_reserved_mb);
  const projectedFreeMemMb = Math.max(0, Math.min(nicely.mem_avail_mb, budgetHeadroomMb) - pendingMemMb);

  const requiredCpus = Math.max(cfg.minFreeCpus, workloadEstimate?.cpus ?? 0);
  const requiredMemMb = Math.max(cfg.minFreeMemMb, workloadEstimate?.memMb ?? 0);

  const metrics = {
    projectedFreeCpus: Number(projectedFreeCpus.toFixed(2)),
    projectedFreeMemMb: Math.round(projectedFreeMemMb),
    pendingCpus: Number(pendingCpus.toFixed(2)),
    pendingMemMb: Math.round(pendingMemMb),
    pendingCount: pending?.count ?? 0,
  };

  if (projectedFreeCpus < requiredCpus || projectedFreeMemMb < requiredMemMb) {
    return {
      eligible: false,
      score: 0,
      capacityBlocked: true,
      ...metrics,
      reason: 'projected free CPU or memory below required headroom for workload after active load and pending reservations',
    };
  }

  const memShare = Math.min(1, projectedFreeMemMb / nicely.mem_budget_mb);
  const queueFactor = 1 / (1 + 0.5 * (nicely.queued ?? 0) + (nicely.queue_oldest_age_s ?? 0) / 60);
  const pressureFactor = Math.min(memPressure.factor, cpuPsiFactor);
  const score = Number((weight * projectedFreeCpus * memShare * queueFactor * pressureFactor).toFixed(3));
  return {
    eligible: score > 0,
    score,
    capacityBlocked: false,
    degraded: false,
    ...metrics,
    memShare: Number(memShare.toFixed(3)),
    queueFactor: Number(queueFactor.toFixed(3)),
    pressureFactor,
    reason: null,
  };
}

function evaluateT3FallbackCandidate(host, weight, pending, now, cfg = DEFAULT_SCORING_CONFIG, workloadEstimate = null) {
  const r = host.resources;
  const sampleTs = host.receivedAt ?? r?.sampledAt ?? 0;
  if (!r || r.cpuUtilization === null || now - sampleTs > 15_000) {
    return { eligible: false, score: 0, capacityBlocked: false, degraded: true, reason: 'T3 resource reading stale or unavailable' };
  }
  if (chooseLoadBalancedEnvironment([{ ...host, weight }], now) === null) {
    return { eligible: false, score: 0, capacityBlocked: true, degraded: true, reason: 'over T3 CPU or memory thresholds' };
  }
  const pendingCpus = pending?.cpus ?? 0;
  const pendingMemMb = pending?.memMb ?? 0;
  const totalMemMb = r.totalMemoryBytes / 1048576;
  const availMemMb = r.availableMemoryBytes / 1048576;
  const projectedFreeCpus = Math.max(0, r.cpuCount * (1 - r.cpuUtilization) - pendingCpus);
  const projectedFreeMemMb = Math.max(0, availMemMb - pendingMemMb);

  const requiredCpus = Math.max(cfg.minFreeCpus, workloadEstimate?.cpus ?? 0);
  const requiredMemMb = Math.max(cfg.minFreeMemMb, workloadEstimate?.memMb ?? 0);

  const metrics = {
    projectedFreeCpus: Number(projectedFreeCpus.toFixed(2)),
    projectedFreeMemMb: Math.round(projectedFreeMemMb),
    pendingCpus: Number(pendingCpus.toFixed(2)),
    pendingMemMb: Math.round(pendingMemMb),
    pendingCount: pending?.count ?? 0,
  };
  if (projectedFreeCpus < requiredCpus || projectedFreeMemMb < requiredMemMb) {
    return {
      eligible: false,
      score: 0,
      capacityBlocked: true,
      degraded: true,
      ...metrics,
      reason: 'projected free CPU or memory below required headroom for workload after active load and pending reservations',
    };
  }
  const memShare = Math.min(1, projectedFreeMemMb / Math.max(1, totalMemMb));
  const score = Number((weight * projectedFreeCpus * memShare * cfg.t3FallbackPenalty).toFixed(3));
  return { eligible: score > 0, score, capacityBlocked: false, degraded: true, ...metrics, memShare: Number(memShare.toFixed(3)), reason: null };
}

const scopeToken = s => s.toLowerCase().replace(/[^a-z0-9]+/g, '_');

// Whether T3's usageLimits windows bar `model` on this provider right now. Mirrors T3's
// exhaustedUsageWindow: T3 parks delegated launches against such a provider until the window resets.
function windowAppliesToModel(w, driver, model) {
  if (w.modelIds && !w.modelIds.includes(model)) return false;
  if (w.providerIds && !w.providerIds.includes(model.split('/')[0])) return false;
  // Claude scopes weekly windows to a model family by id (seven_day_fable bars only models naming "fable").
  if (driver === 'claudeAgent' && w.id.startsWith('seven_day_')) return scopeToken(model).includes(w.id.slice('seven_day_'.length));
  // Antigravity splits its windows between the gemini and third-party families.
  if (driver === 'antigravity') {
    const family = /^(gemini|3p)-/.exec(w.id)?.[1];
    const modelFamily = /^(gemini|claude|gpt)-/.exec(model)?.[1];
    if (family && modelFamily) return (family === 'gemini') === (modelFamily === 'gemini');
  }
  return true;
}

export function quotaExhaustedUntil(provider, model, now) {
  const windows = provider.usageLimits?.windows ?? [];
  // Claude's monthly spend cap is not a hard stop while its session or weekly windows are reported.
  const hasClaudeRate = provider.driver === 'claudeAgent' && windows.some(w => w.id === 'five_hour' || w.id === 'seven_day');
  const blocking = windows.filter(w => {
    if (hasClaudeRate && w.id === 'monthly_spend') return false;
    if (!(w.usedPercent >= 100) || !windowAppliesToModel(w, provider.driver, model)) return false;
    const reset = Date.parse(w.resetsAt ?? '');
    return !Number.isFinite(reset) || reset > now;
  });
  if (blocking.length === 0) return null;
  // Every blocking window must reset before the model is usable again. A window with no readable
  // reset time bars it until the next probe says otherwise.
  const resets = blocking.map(w => Date.parse(w.resetsAt ?? '')).filter(Number.isFinite);
  return resets.length ? new Date(Math.max(...resets)).toISOString() : 'next probe';
}

export function choosePlacement(input, preferences, hosts, localId, now = Date.now(), options = {}) {
  if (!preferences.loadBalancingEnabled) {
    return { status: 'disabled', reason: 'T3 automatic load balancing is disabled in the saved client preferences.' };
  }
  const cfg = { ...DEFAULT_SCORING_CONFIG, ...(options.scoringConfig ?? {}) };
  const pendingMap = options.pendingDemandByHost instanceof Map ? options.pendingDemandByHost : new Map();
  const senderId = input.senderEnvironmentId ?? localId;
  const hostAffinity = input.hostAffinity ?? 'any';
  const workload = input.workload ?? (input.isolation === 'worktree' ? 'build' : 'light');
  const workloadEstimate = options.workloadEstimate
    ?? options.workloadEstimates?.[workload]
    ?? DEFAULT_WORKLOAD_ESTIMATES[workload]
    ?? DEFAULT_WORKLOAD_ESTIMATES.build;

  const useProjectedScorer = hosts.some(host => host.nicely != null || host.nicelyConfigured === true);

  const candidates = hosts.map(host => {
    const weight = preferences.loadBalancingWeights[host.environmentId] ?? 50;
    const projects = host.projects?.filter(p => p.repository === input.repository) ?? [];
    const project = projects.length === 1 ? projects[0] : null;
    // A new worktree can start from a fresh clone (unless the caller opts out); shared and local work need the existing checkout.
    const cold = input.allowClone !== false && projects.length === 0 && input.isolation === 'worktree' && hostAffinity !== 'local';
    const provider = host.providers?.find(p => p.instanceId === input.providerInstanceId);
    const enabled = (project && host.projectOverrides?.[project.id]?.providerInstances?.[input.providerInstanceId]?.enabled) ?? provider?.enabled;
    const pending = pendingMap.get(host.environmentId) ?? { cpus: 0, memMb: 0, count: 0 };

    let reason = host.error;
    if (!reason && host.reachableFrom && host.environmentId !== senderId && !host.reachableFrom.includes(senderId)) reason = 'host not reachable from sender';
    if (!reason && hostAffinity === 'local' && host.environmentId !== senderId) reason = 'host affinity restricted to local host';
    if (!reason && weight === 0) reason = 'manual-only weight';
    if (!reason && !project && !cold) reason = projects.length > 1 ? 'ambiguous project matches' : 'repository not registered';
    if (!reason && (!provider || !enabled || !provider.installed || provider.status === 'error' || provider.auth === 'unauthenticated' || provider.availability === 'unavailable')) {
      reason = 'provider not eligible';
    }
    if (!reason && !provider.models.includes(input.model)) reason = 'requested model not advertised';
    const quotaUntil = reason ? null : quotaExhaustedUntil(provider, input.model, now);
    if (quotaUntil) reason = `quota exhausted until ${quotaUntil}`;
    const cooled = reason ? null : activeCooldown(options.cooldowns, { providerInstanceId: input.providerInstanceId, model: input.model, environmentId: host.environmentId });
    if (cooled) reason = `launch cooldown until ${new Date(cooled.expiresAt).toISOString()}: ${cooled.reason}`;
    // A host whose checkout of this repository just failed to provision a worktree would fail the next one too.
    const failedAt = project?.provisionFailedAt;
    if (!reason && input.isolation === 'worktree' && failedAt && now - failedAt < cfg.provisionFailureCooldownMs) {
      reason = `worktree provisioning failed at ${new Date(failedAt).toISOString()}; retry after ${new Date(failedAt + cfg.provisionFailureCooldownMs).toISOString()}`;
    }

    if (reason) {
      return {
        ...host, project, cold, weight, eligible: false, capacityBlocked: false, degraded: false, reason,
        loadSource: host.nicely ? 'nicely' : 't3',
        score: null, headroom: null, pending,
      };
    }

    if (useProjectedScorer) {
      const loadSource = host.nicely ? 'nicely' : 't3_fallback';
      const evalResult = host.nicely
        ? evaluateNicelyCandidate(host.nicely, weight, pending, now, cfg, workloadEstimate)
        : evaluateT3FallbackCandidate(host, weight, pending, now, cfg, workloadEstimate);
      return {
        ...host, project, cold, weight,
        eligible: evalResult.eligible,
        capacityBlocked: evalResult.capacityBlocked === true,
        degraded: evalResult.degraded === true,
        reason: evalResult.reason,
        loadSource,
        score: evalResult.score,
        headroom: evalResult,
        pending,
      };
    }

    const r = host.resources;
    const sampleTs = host.receivedAt ?? r?.sampledAt ?? 0;
    const staleOrMissing = !r || r.cpuUtilization === null || now - sampleTs > 15_000;
    const eligible = !staleOrMissing && chooseLoadBalancedEnvironment([{ ...host, weight }], now) !== null;
    return {
      ...host, project, cold, weight, eligible,
      capacityBlocked: !staleOrMissing && !eligible,
      degraded: false,
      reason: eligible
        ? null
        : staleOrMissing
          ? 'T3 resource reading stale or unavailable'
          : 'over T3 CPU or memory thresholds',
      loadSource: 't3',
      score: null, headroom: null, pending: { cpus: 0, memMb: 0, count: 0 },
    };
  });

  let selectedId = null;
  if (useProjectedScorer) {
    // Prefer healthy nicely-backed hosts over degraded t3_fallback hosts whenever any nicely host is eligible.
    const eligibleHealthy = candidates.filter(c => c.eligible && !c.degraded);
    const pool = eligibleHealthy.length > 0 ? eligibleHealthy : candidates.filter(c => c.eligible);
    const localFactor = cfg.localPreferenceFactor ?? 1;
    let bestEffective = 0;
    let bestIsLocal = false;
    for (const c of pool) {
      const isLocal = c.environmentId === senderId;
      const effective = Number((c.score * (isLocal ? localFactor : 1)).toFixed(3));
      c.effectiveScore = effective;
      if (effective > bestEffective || (effective === bestEffective && isLocal && !bestIsLocal)) {
        bestEffective = effective;
        bestIsLocal = isLocal;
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
    needsClone: c.cold,
    reason: c.reason,
    loadSource: c.loadSource,
    ...(c.nicelyError ? { nicelyError: c.nicelyError } : {}),
    ...(c.score !== null ? { score: c.score } : {}),
    ...(c.effectiveScore !== undefined && c.effectiveScore !== c.score ? { effectiveScore: c.effectiveScore } : {}),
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

  // Counts hosts with the repository registered; a cold host is not one until it is cloned.
  const registeredRepoHostCount = candidates.filter(c => Boolean(c.project)).length;
  const singleHostRepo = registeredRepoHostCount === 1;

  if (!selected) {
    const capacityBlocked = candidates.some(c => c.capacityBlocked === true);
    return {
      status: 'unavailable',
      reason: 'No eligible host. Defer the launch; do not silently fall back locally.',
      singleHostRepo,
      ...(capacityBlocked ? { retryAfterSeconds: cfg.retryAfterSeconds } : {}),
      candidates: diagnostics,
    };
  }

  return {
    status: 'selected',
    target: {
      environmentId: selectedId,
      projectId: selected.project?.id ?? null,
      providerInstanceId: input.providerInstanceId,
      model: input.model,
    },
    needsClone: selected.cold,
    ...(selected.cold ? { clone: cloneInstructions(input.repository, selected.cloneRoot ?? DEFAULT_CLONE_ROOT) } : {}),
    isolation: input.isolation,
    dispatchVia: 'delegate_task',
    loadSource: selected.loadSource,
    label: selected.label,
    singleHostRepo,
    selectedAt: now,
    expiresAt: now + 15000,
    limitation: useProjectedScorer
      ? 'Soft dispatch reservations hold estimated pending CPU/MB until TTL decay or nicely reports the threadId in active_threads. Call confirm_delegate_placement after launch.'
      : 'A placement recommendation is not a capacity reservation. Re-query immediately before delegation. Shared isolation uses the existing checkout.',
    candidates: diagnostics,
  };
}

// Builds the arguments for t3_project_clone and t3_project_create, which a cold host needs before delegate_task.
function cloneInstructions(repository, cloneRoot) {
  const title = repository.split('/').pop();
  return { repository, remoteUrl: `https://${repository}.git`, destinationPath: `${cloneRoot.replace(/\/+$/, '')}/${title}`, title };
}

// Walks the rungs in order and returns the first one with an eligible host that has capacity,
// recording why each earlier rung was passed over.
export function choosePlacementLadder(input, rungs, skipped, ...rest) {
  const passedOver = [...skipped];
  let last = null;
  let retryAfterSeconds;
  for (const rung of rungs) {
    const res = choosePlacement({ ...input, providerInstanceId: rung.providerInstanceId, model: rung.model }, ...rest);
    if (res.status === 'disabled') return res;
    if (res.status === 'selected') {
      return { ...res, target: { ...res.target, ...(rung.effort ? { effort: rung.effort } : {}) }, rung: rung.text, skipped: passedOver };
    }
    last = res;
    retryAfterSeconds ??= res.retryAfterSeconds;
    passedOver.push({
      rung: rung.text,
      reason: res.candidates.map(c => `${c.label}: ${c.reason ?? 'not selected'}`).join('; '),
      ...(res.retryAfterSeconds ? { capacityBlocked: true } : {}),
    });
  }
  return {
    ...(last ?? { status: 'unavailable', reason: 'No eligible rung. Defer the launch; do not silently fall back locally.', candidates: [] }),
    ...(retryAfterSeconds ? { retryAfterSeconds } : {}),
    skipped: passedOver,
  };
}
