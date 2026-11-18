import { chooseLoadBalancedEnvironment } from '../vendor/load-balancing.ts';

export function choosePlacement(input, preferences, hosts, localId, now = Date.now()) {
  if (!preferences.loadBalancingEnabled) return { status: 'disabled', reason: 'T3 automatic load balancing is disabled in the saved client preferences.' };
  const remoteWorktreesSupported = hosts.some(host => host.environmentId === localId && !host.error && host.remoteDelegatedWorktrees === true);
  const candidates = hosts.map(host => {
    const weight = preferences.loadBalancingWeights[host.environmentId] ?? 50;
    const projects = host.projects?.filter(p => p.repository === input.repository) ?? [];
    const project = projects.length === 1 ? projects[0] : null;
    const provider = host.providers?.find(p => p.instanceId === input.providerInstanceId);
    const enabled = project && (host.projectOverrides?.[project.id]?.providerInstances?.[input.providerInstanceId]?.enabled ?? provider?.enabled);
    let reason = host.error;
    if (!reason && weight === 0) reason = 'manual-only weight';
    if (!reason && !project) reason = projects.length > 1 ? 'ambiguous project matches' : 'repository not registered';
    if (!reason && (!provider || !enabled || !provider.installed || provider.status === 'error' || provider.auth === 'unauthenticated' || provider.availability === 'unavailable')) reason = 'provider not eligible';
    if (!reason && !provider.models.includes(input.model)) reason = 'requested model not advertised';
    if (!reason && input.isolation === 'worktree' && host.environmentId !== localId && !remoteWorktreesSupported) reason = 'sending T3 server does not advertise remote worktree delegation';
    const eligible = !reason && chooseLoadBalancedEnvironment([{ ...host, weight }], now) !== null;
    return { ...host, project, weight, eligible, reason: reason ?? (eligible ? null : 'resource reading stale, unavailable, or over T3 CPU/memory thresholds') };
  });
  const selectedId = chooseLoadBalancedEnvironment(candidates.filter(c => c.eligible), now);
  const selected = candidates.find(c => c.environmentId === selectedId);
  const diagnostics = candidates.map(c => ({ environmentId: c.environmentId, label: c.label, weight: c.weight, eligible: c.eligible, reason: c.reason, resources: c.resources ?? null }));
  if (!selected) return { status: 'unavailable', reason: 'No eligible host. Defer the launch; do not silently fall back locally.', candidates: diagnostics };
  return {
    status: 'selected', target: { environmentId: selectedId, projectId: selected.project.id, providerInstanceId: input.providerInstanceId, model: input.model },
    isolation: input.isolation, label: selected.label, selectedAt: now, expiresAt: now + 15000,
    limitation: 'A placement recommendation is not a capacity reservation. Re-query immediately before delegation. Shared isolation uses the existing checkout.',
    candidates: diagnostics,
  };
}
