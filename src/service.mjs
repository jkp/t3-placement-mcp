import { readFile, appendFile, mkdir } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import * as z from 'zod/v4';
import { collectLocal } from './collector.mjs';
import { fetchNicelyStatus } from './nicely.mjs';
import { choosePlacement, choosePlacementLadder } from './placement.mjs';
import { DEFAULT_LADDERS, resolveRungs, rungSchema } from './ladders.mjs';
import { CooldownStore } from './cooldowns.mjs';
import { createProvisioningReporter } from './fleet-report.mjs';
import { ReservationStore, DEFAULT_WORKLOAD_ESTIMATES } from './reservations.mjs';

export const inputSchema = z.object({
  repository: z.string().min(1).describe('Exact T3 repository canonical key, e.g. github.com/supertest-ai/supertest'),
  providerInstanceId: z.string().min(1).optional().describe('With model: a one-rung ladder. Give this, or role, or ladder.'),
  model: z.string().min(1).optional(),
  role: z.string().min(1).optional().describe('Name of a ladder in the placement config (or a built-in default such as builder or reviewer): the first rung with an eligible host that has capacity wins'),
  ladder: z.array(rungSchema).min(1).optional().describe('Explicit ordered rungs, each provider:model[:effort]'),
  exclude: z.array(rungSchema).optional().describe('Rungs to skip, matched on provider and model (e.g. one that just failed to launch)'),
  excludeFamilies: z.array(z.string().min(1)).optional().describe('Provider families to skip, e.g. the builder\'s family when choosing a reviewer; claude and claudeAgent are the same family'),
  isolation: z.enum(['shared', 'worktree']).describe('worktree is delegated natively by T3 to the selected host, which may first need the repository cloned (needsClone); shared uses an existing checkout'),
  senderEnvironmentId: z.string().min(1).optional().describe('Environment ID of the calling coordinator (defaults to localEnvironmentId in server config; pass when calling a shared placement server from another host)'),
  workload: z.enum(['build', 'light']).optional().describe('Pending CPU/MB reservation profile: build (default for worktree) or light (default for shared)'),
  hostAffinity: z.enum(['any', 'local']).optional().describe('Set local when a slice depends on local unpublished commits or host-local binary assets (e.g. cached PNGs)'),
  dispatchMode: z.enum(['delegate_task', 'sub_coordinator']).optional().describe('Deprecated and ignored; accepted so existing callers keep working until fleet cutover'),
  allowClone: z.boolean().optional().describe('Default true: a worktree may target a host without the repository registered (needsClone). Pass false if you cannot clone and register it there first'),
  reserve: z.boolean().optional().describe('Record a decaying pending CPU/MB reservation on the selected host (defaults to true when reservationsFile or nicelyStatusUrl is configured). Existing reservations are still read even when false.'),
}).refine(i => [Boolean(i.providerInstanceId && i.model), Boolean(i.role), Boolean(i.ladder)].filter(Boolean).length === 1, 'Give exactly one of providerInstanceId with model, role, or ladder');

export const confirmInputSchema = z.object({
  reservationId: z.string().min(1),
  threadId: z.string().min(1),
});

export const releaseInputSchema = z.object({
  reservationId: z.string().min(1),
});

export const launchFailureInputSchema = z.object({
  providerInstanceId: z.string().min(1),
  model: z.string().min(1),
  environmentId: z.string().min(1).optional().describe('Host the launch failed on; omit to cool the provider and model down everywhere'),
  reason: z.string().min(1).max(200).describe('Why the launch failed, e.g. stuck in starting or usage_limit'),
  until: z.string().datetime().optional().describe('ISO timestamp the provider and model may be tried again (default one hour from now)'),
});

const workloadEstimateSchema = z.object({
  cpus: z.number().nonnegative(),
  memMb: z.number().nonnegative(),
  ttlMs: z.number().int().positive(),
});

const configSchema = z.object({
  preferencesFile: z.string().min(1).optional(),
  loadBalancing: z.object({
    enabled: z.boolean(),
    weights: z.record(z.string(), z.number().int().min(0).max(100)),
  }).optional().describe('Used when preferencesFile is absent: a headless worker has no desktop client-settings.json'),
  localEnvironmentId: z.string().min(1),
  ladders: z.record(z.string().min(1), z.array(rungSchema).min(1)).optional().describe('Role name to ordered rungs, each provider:model[:effort]; replaces a built-in default of the same name'),
  cloneRoot: z.string().min(1).optional().describe('Directory a cold host clones a repository into (default ~/Development); a host entry may override it'),
  reservationsFile: z.string().min(1).nullable().optional(),
  cooldownsFile: z.string().min(1).optional().describe('Launch-failure cooldowns; defaults to cooldowns.json beside the reservations file, or beside this config'),
  decisionsLogFile: z.string().min(1).nullable().optional(),
  http: z.object({
    allowedHosts: z.array(z.string().min(1)).optional(),
  }).optional(),
  eligibilityCacheTtlMs: z.number().int().nonnegative().optional(),
  errorCacheTtlMs: z.number().int().nonnegative().optional(),
  workloadEstimates: z.object({
    build: workloadEstimateSchema.optional(),
    light: workloadEstimateSchema.optional(),
  }).optional(),
  scoringConfig: z.object({
    minFreeCpus: z.number().nonnegative().optional(),
    minFreeMemMb: z.number().nonnegative().optional(),
    maxQueueAgeS: z.number().positive().optional(),
    nicelyMaxAgeMs: z.number().int().positive().optional(),
    warnPressureFactor: z.number().positive().max(1).optional(),
    cpuPsiWarnPct: z.number().positive().max(100).optional(),
    cpuPsiCriticalPct: z.number().positive().max(100).optional(),
    memPsiWarnPct: z.number().positive().max(100).optional(),
    memPsiCriticalPct: z.number().positive().max(100).optional(),
    t3FallbackPenalty: z.number().positive().max(1).optional(),
    localPreferenceFactor: z.number().min(1).max(10).optional(),
    retryAfterSeconds: z.number().int().positive().optional(),
    provisionFailureCooldownMs: z.number().int().nonnegative().optional().describe('How long a host is skipped for worktrees of a repository after T3 failed to provision one there'),
  }).optional(),
  hosts: z.array(z.object({
    environmentId: z.string().min(1),
    label: z.string().min(1),
    ssh: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._@-]*$/).optional(),
    t3Origin: z.string().url().optional(),
    nicelyStatusUrl: z.string().url().optional(),
    sessionFile: z.string().min(1),
    reachableFrom: z.array(z.string().min(1)).optional().describe('Sender environment IDs with a T3 link to this host; omit when every sender can reach it'),
    baseDir: z.string().optional(),
    cloneRoot: z.string().min(1).optional(),
    t3TimeoutMs: z.number().int().positive().optional(),
  })).min(1),
}).refine(c => c.preferencesFile || c.loadBalancing, 'Set preferencesFile or loadBalancing');

const preferencesSchema = z.object({
  loadBalancingEnabled: z.boolean(),
  loadBalancingWeights: z.record(z.string(), z.number().int().min(0).max(100)),
});

const resourcesSchema = z.object({
  sampledAt: z.number().finite(),
  cpuCount: z.number().positive(),
  cpuUtilization: z.number().min(0).max(1).nullable(),
  availableMemoryBytes: z.number().nonnegative(),
  totalMemoryBytes: z.number().positive(),
});

const eligibilityCache = new Map();
const errorCache = new Map();
const inFlightCollections = new Map();
const reportProvisioning = createProvisioningReporter();

export function clearCaches() {
  eligibilityCache.clear();
  errorCache.clear();
  inFlightCollections.clear();
}

function sanitizeErrorMessage(error, fallback = 'Upstream request failed') {
  if (!error) return fallback;
  if (error instanceof z.ZodError) return 'Invalid payload schema';
  if (error instanceof SyntaxError) return 'Invalid JSON response';
  if (typeof error.code === 'string') return `I/O error (${error.code})`;
  const msg = String(error.message ?? fallback);
  if (msg.length > 160) return msg.slice(0, 160);
  return msg;
}

function resolveReservationsFile(resolvedConfigPath, config) {
  if (config.reservationsFile === null) return null;
  if (typeof config.reservationsFile === 'string') return config.reservationsFile;
  const anyNicely = config.hosts.some(h => Boolean(h.nicelyStatusUrl));
  if (!anyNicely) return null;
  return join(dirname(resolvedConfigPath), 'reservations.json');
}

function getCooldownStore(resolvedConfigPath, config) {
  const reservationsFile = resolveReservationsFile(resolvedConfigPath, config);
  return new CooldownStore(config.cooldownsFile ?? join(dirname(reservationsFile ?? resolvedConfigPath), 'cooldowns.json'));
}

function getReservationStore(reservationsFile) {
  return reservationsFile ? new ReservationStore(reservationsFile) : null;
}

async function appendDecisionLog(logFile, record) {
  if (!logFile) return;
  try {
    await mkdir(dirname(logFile), { recursive: true, mode: 0o700 });
    await appendFile(logFile, JSON.stringify(record) + '\n', { mode: 0o600 });
  } catch {}
}

async function collectRemote(host) {
  const timeoutMs = host.t3TimeoutMs ?? 10000;
  const collector = await readFile(new URL('./collector.mjs', import.meta.url), 'utf8');
  const code = collector + '\ntry { console.log(JSON.stringify(await collectLocal(' + JSON.stringify({ baseDir: host.baseDir, sessionFile: host.sessionFile, timeoutMs }) + '))); } catch { console.error("Remote T3 read failed; check service and read-only session"); process.exitCode = 1; }';
  return new Promise((resolve, reject) => {
    const child = execFile('ssh', ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=5', host.ssh, 'node', '--input-type=module'], { timeout: timeoutMs + 2000, maxBuffer: 4 * 1024 * 1024 }, (error, stdout) => {
      if (error) reject(new Error('Remote host read failed; check SSH, T3 and its read-only session'));
      else { try { resolve(JSON.parse(stdout)); } catch { reject(new Error('Invalid remote T3 response')); } }
    });
    child.stdin.on('error', () => {});
    child.stdin.end(code);
  });
}

async function fetchFreshT3Host(host, cacheKey, eligibilityTtlMs, errorCacheTtlMs) {
  const existing = inFlightCollections.get(cacheKey);
  if (existing) return existing;

  const promise = (async () => {
    try {
      const timeoutMs = host.t3TimeoutMs ?? 20000;
      const snapshot = host.t3Origin
        ? await collectLocal({ sessionFile: host.sessionFile, origin: host.t3Origin, timeoutMs })
        : host.ssh
          ? await collectRemote(host)
          : await collectLocal({ sessionFile: host.sessionFile, baseDir: host.baseDir, timeoutMs });
      if (snapshot.environmentId !== host.environmentId) throw new Error('Host identity does not match configuration');
      resourcesSchema.parse(snapshot.resources);
      // Not awaited: flagging a provisioning failure in coord must never delay or fail placement.
      void reportProvisioning(snapshot);
      const receivedAt = Date.now();
      const entry = { ...snapshot, label: host.label, receivedAt };
      errorCache.delete(cacheKey);
      if (eligibilityTtlMs > 0) {
        // Cache ONLY slow-changing eligibility metadata (never stale resources).
        eligibilityCache.set(cacheKey, {
          cachedAt: receivedAt,
          eligibility: {
            environmentId: entry.environmentId,
            label: entry.label,
            serverVersion: entry.serverVersion,
            projects: entry.projects,
            providers: entry.providers,
            projectOverrides: entry.projectOverrides,
          },
        });
      }
      return entry;
    } catch (error) {
      if (errorCacheTtlMs > 0) {
        errorCache.set(cacheKey, { cachedAt: Date.now(), error });
      }
      throw error;
    } finally {
      inFlightCollections.delete(cacheKey);
    }
  })();

  inFlightCollections.set(cacheKey, promise);
  return promise;
}

async function collectT3Host(host, { useEligibilityCache, eligibilityTtlMs, errorCacheTtlMs, now, repository }) {
  const cacheKey = `${host.environmentId}:${host.t3Origin ?? host.ssh ?? host.baseDir ?? ''}:${host.sessionFile}`;
  if (useEligibilityCache && eligibilityTtlMs > 0) {
    const cached = eligibilityCache.get(cacheKey);
    // A cached miss is not trusted: the repository may have just been cloned and registered there.
    if (cached && now - cached.cachedAt < eligibilityTtlMs && cached.eligibility.projects?.some(p => p.repository === repository)) {
      return { ...cached.eligibility, resources: null, receivedAt: null, fromEligibilityCache: true };
    }
  }
  if (errorCacheTtlMs > 0) {
    const cachedErr = errorCache.get(cacheKey);
    if (cachedErr && now - cachedErr.cachedAt < errorCacheTtlMs) {
      throw cachedErr.error;
    }
  }
  return fetchFreshT3Host(host, cacheKey, eligibilityTtlMs, errorCacheTtlMs);
}

function resolveConfigPath(configPath) {
  return configPath ?? process.env.T3_PLACEMENT_CONFIG ?? join(homedir(), '.config/t3-placement-mcp/config.json');
}

async function loadConfigAndPrefs(resolvedConfigPath) {
  const config = configSchema.parse(JSON.parse(await readFile(resolvedConfigPath, 'utf8')));
  if (!config.preferencesFile) {
    return { config, preferences: { loadBalancingEnabled: config.loadBalancing.enabled, loadBalancingWeights: config.loadBalancing.weights } };
  }
  let preferences;
  try {
    preferences = preferencesSchema.parse(JSON.parse(await readFile(config.preferencesFile, 'utf8')));
  } catch (error) {
    if (error?.code === 'ENOENT') {
      throw new Error(`T3 client preferences file not found at ${config.preferencesFile}. Point preferencesFile to the desktop client's client-settings.json or call a shared placement server that has it.`);
    }
    throw error;
  }
  return { config, preferences };
}

export async function choose(input, configPath) {
  const resolvedConfigPath = resolveConfigPath(configPath);
  input = inputSchema.parse(input);
  const { config, preferences } = await loadConfigAndPrefs(resolvedConfigPath);
  const senderId = input.senderEnvironmentId ?? config.localEnvironmentId;
  const { rungs, skipped } = resolveRungs(input, { ...DEFAULT_LADDERS, ...config.ladders });
  if (!preferences.loadBalancingEnabled) return choosePlacement(input, preferences, [], senderId);

  const now = Date.now();
  const reservationsFile = resolveReservationsFile(resolvedConfigPath, config);
  const store = getReservationStore(reservationsFile);
  const shouldReserve = Boolean(store) && (input.reserve ?? true);
  const errorCacheTtlMs = config.errorCacheTtlMs ?? 10_000;

  // Phase 1: collect T3 eligibility/resources for all hosts in parallel.
  const t3Entries = await Promise.all(config.hosts.map(async host => {
    const hasNicely = Boolean(host.nicelyStatusUrl);
    if ((preferences.loadBalancingWeights[host.environmentId] ?? 50) === 0) {
      return { host, entry: { ...host, nicelyConfigured: hasNicely, error: 'manual-only weight' }, skipNicely: true };
    }
    const eligibilityTtlMs = hasNicely ? (config.eligibilityCacheTtlMs ?? 60_000) : 0;
    try {
      const value = await collectT3Host(host, {
        useEligibilityCache: hasNicely,
        eligibilityTtlMs,
        errorCacheTtlMs,
        now,
        repository: input.repository,
      });
      return { host, entry: { ...value, nicelyConfigured: hasNicely }, eligibilityTtlMs, skipNicely: false };
    } catch (error) {
      return {
        host,
        entry: {
          environmentId: host.environmentId,
          label: host.label,
          nicelyConfigured: hasNicely,
          error: error instanceof z.ZodError
            ? 'Invalid T3 resource snapshot'
            : typeof error?.code === 'string'
              ? 'T3 state or credential file unavailable'
              : sanitizeErrorMessage(error, 'T3 host read failed'),
        },
        skipNicely: true,
      };
    }
  }));

  // Phase 2: fetch live nicely telemetry after T3 eligibility so a slow/offline peer never ages out a healthy peer's reading.
  const collected = await Promise.all(t3Entries.map(async ({ host, entry, eligibilityTtlMs, skipNicely }) => {
    if (skipNicely || !host.nicelyStatusUrl) return entry;
    try {
      const status = await fetchNicelyStatus(host.nicelyStatusUrl);
      return { ...entry, nicely: { ...status, receivedAt: Date.now() } };
    } catch (error) {
      const nicelyError = sanitizeErrorMessage(error, 'Nicely status unavailable');
      let hostEntry = { ...entry, nicelyError };
      // Refresh T3 resources if eligibility came from cache or aged while waiting on peers so fallback is fresh.
      if (hostEntry.fromEligibilityCache || !hostEntry.resources || (Date.now() - (hostEntry.receivedAt ?? 0) > 10_000)) {
        try {
          const fresh = await collectT3Host(host, {
            useEligibilityCache: false,
            eligibilityTtlMs,
            errorCacheTtlMs: 0,
            now: Date.now(),
          });
          hostEntry = { ...fresh, nicelyConfigured: true, nicelyError };
        } catch {}
      }
      return hostEntry;
    }
  }));
  const hosts = collected.map((entry, i) => ({ ...entry, reachableFrom: config.hosts[i].reachableFrom, cloneRoot: config.hosts[i].cloneRoot ?? config.cloneRoot }));

  const workload = input.workload ?? (input.isolation === 'worktree' ? 'build' : 'light');
  const estimates = {
    build: { ...DEFAULT_WORKLOAD_ESTIMATES.build, ...(config.workloadEstimates?.build ?? {}) },
    light: { ...DEFAULT_WORKLOAD_ESTIMATES.light, ...(config.workloadEstimates?.light ?? {}) },
  };

  const evaluateAndMaybeReserve = async () => {
    const evalNow = Date.now();
    // Cooldowns are advisory: a broken store must not take placement down.
    const cooldowns = await getCooldownStore(resolvedConfigPath, config).active(evalNow).catch(error => {
      console.error(`t3-placement: ignoring cooldowns, store unreadable: ${sanitizeErrorMessage(error)}`);
      return [];
    });
    const activeThreadsByHost = new Map();
    for (const h of hosts) {
      if (Array.isArray(h.nicely?.active_threads) && h.nicely.active_threads.length > 0) {
        activeThreadsByHost.set(h.environmentId, new Set(h.nicely.active_threads));
      }
    }

    const pendingDemandByHost = store
      ? await store.pendingDemandByHost({ now: evalNow, activeThreadsByHost })
      : new Map();

    const decision = choosePlacementLadder(input, rungs, skipped, preferences, hosts, config.localEnvironmentId, evalNow, {
      pendingDemandByHost,
      cooldowns,
      scoringConfig: config.scoringConfig,
      workloadEstimate: estimates[workload],
    });

    if (decision.status === 'selected' && shouldReserve && store) {
      const reservation = await store.reserve({
        environmentId: decision.target.environmentId,
        workload,
        repository: input.repository,
        now: evalNow,
        estimates,
      });
      return {
        ...decision,
        reservation: {
          reservationId: reservation.id,
          workload: reservation.workload,
          cpus: reservation.cpus,
          memMb: reservation.memMb,
          expiresAt: reservation.expiresAt,
        },
      };
    }

    return decision;
  };

  const result = await (store ? store.withLock(evaluateAndMaybeReserve) : evaluateAndMaybeReserve());

  if (config.decisionsLogFile) {
    await appendDecisionLog(config.decisionsLogFile, {
      ts: new Date().toISOString(),
      senderEnvironmentId: senderId,
      repository: input.repository,
      role: input.role ?? null,
      rung: result.rung ?? null,
      skipped: result.skipped ?? [],
      providerInstanceId: result.target?.providerInstanceId ?? input.providerInstanceId ?? null,
      model: result.target?.model ?? input.model ?? null,
      isolation: input.isolation,
      workload,
      reserve: shouldReserve,
      status: result.status,
      selectedEnvironmentId: result.target?.environmentId ?? null,
      selectedLabel: result.label ?? null,
      needsClone: result.needsClone ?? null,
      loadSource: result.loadSource ?? null,
      singleHostRepo: result.singleHostRepo ?? null,
      retryAfterSeconds: result.retryAfterSeconds ?? null,
      reservationId: result.reservation?.reservationId ?? null,
      candidates: (result.candidates ?? []).map(c => ({
        label: c.label,
        eligible: c.eligible,
        loadSource: c.loadSource,
        score: c.score ?? null,
        effectiveScore: c.effectiveScore ?? null,
        projectedFreeCpus: c.projectedFreeCpus ?? null,
        projectedFreeMemMb: c.projectedFreeMemMb ?? null,
        pendingCount: c.pendingCount ?? 0,
        reason: c.reason ?? null,
      })),
    });
  }

  return result;
}

export async function confirmPlacement(input, configPath) {
  const resolvedConfigPath = resolveConfigPath(configPath);
  const parsed = confirmInputSchema.parse(input);
  const config = configSchema.parse(JSON.parse(await readFile(resolvedConfigPath, 'utf8')));
  const store = getReservationStore(resolveReservationsFile(resolvedConfigPath, config));
  if (!store) return { confirmed: false, reason: 'reservations are disabled in adapter configuration' };
  return store.confirm(parsed);
}

export async function releasePlacement(input, configPath) {
  const resolvedConfigPath = resolveConfigPath(configPath);
  const parsed = releaseInputSchema.parse(input);
  const config = configSchema.parse(JSON.parse(await readFile(resolvedConfigPath, 'utf8')));
  const store = getReservationStore(resolveReservationsFile(resolvedConfigPath, config));
  if (!store) return { released: false, reservationId: parsed.reservationId, reason: 'reservations are disabled in adapter configuration' };
  return store.release(parsed);
}

export async function reportLaunchFailure(input, configPath) {
  const resolvedConfigPath = resolveConfigPath(configPath);
  const parsed = launchFailureInputSchema.parse(input);
  const config = configSchema.parse(JSON.parse(await readFile(resolvedConfigPath, 'utf8')));
  const entry = await getCooldownStore(resolvedConfigPath, config).report(parsed);
  return { recorded: true, providerInstanceId: entry.providerInstanceId, model: entry.model, environmentId: entry.environmentId, until: new Date(entry.expiresAt).toISOString() };
}
