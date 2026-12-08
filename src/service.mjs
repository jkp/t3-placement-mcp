import { readFile } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { homedir } from 'node:os';
import { join } from 'node:path';
import * as z from 'zod/v4';
import { collectLocal } from './collector.mjs';
import { fetchNicelyStatus } from './nicely.mjs';
import { choosePlacement } from './placement.mjs';
import { ReservationStore, DEFAULT_WORKLOAD_ESTIMATES } from './reservations.mjs';

export const inputSchema = z.object({
  repository: z.string().min(1).describe('Exact T3 repository canonical key, e.g. github.com/supertest-ai/supertest'),
  providerInstanceId: z.string().min(1),
  model: z.string().min(1),
  isolation: z.enum(['shared', 'worktree']).describe('worktree requires the sending T3 server to advertise remote isolated delegation unless dispatchMode is sub_coordinator; shared uses an existing checkout'),
  workload: z.enum(['build', 'light']).optional().describe('Pending CPU/MB reservation profile: build (default for worktree) or light (default for shared)'),
  hostAffinity: z.enum(['any', 'local']).optional().describe('Set local when a slice depends on local unpublished commits or host-local binary assets (e.g. cached PNGs)'),
  dispatchMode: z.enum(['delegate_task', 'sub_coordinator']).optional().describe('delegate_task (default) enforces T3 remote worktree capability; sub_coordinator permits routing remote worktree slices via a snoozed sub:<initiative>/<host> worker pool'),
  reserve: z.boolean().optional().describe('Record a decaying pending CPU/MB reservation on the selected host (defaults to true when reservationsFile or nicelyStatusUrl is configured)'),
});

export const confirmInputSchema = z.object({
  reservationId: z.string().min(1),
  threadId: z.string().min(1),
});

export const releaseInputSchema = z.object({
  reservationId: z.string().min(1),
});

const workloadEstimateSchema = z.object({
  cpus: z.number().nonnegative(),
  memMb: z.number().nonnegative(),
  ttlMs: z.number().int().positive(),
});

const configSchema = z.object({
  preferencesFile: z.string().min(1),
  localEnvironmentId: z.string().min(1),
  reservationsFile: z.string().min(1).nullable().optional(),
  eligibilityCacheTtlMs: z.number().int().nonnegative().optional(),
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
    retryAfterSeconds: z.number().int().positive().optional(),
  }).optional(),
  hosts: z.array(z.object({
    environmentId: z.string().min(1),
    label: z.string().min(1),
    ssh: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._@-]*$/).optional(),
    t3Origin: z.string().url().optional(),
    nicelyStatusUrl: z.string().url().optional(),
    sessionFile: z.string().min(1),
    baseDir: z.string().optional(),
    t3TimeoutMs: z.number().int().positive().optional(),
  })).min(1),
});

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
const memoryStores = new Map();
const storeLocks = new Map();

function withStoreLock(key, fn) {
  const prev = storeLocks.get(key) ?? Promise.resolve();
  const next = prev.then(fn, fn);
  storeLocks.set(key, next.catch(() => {}));
  return next;
}

function getReservationStore(configPath, reservationsFile) {
  if (reservationsFile) return new ReservationStore(reservationsFile);
  if (!memoryStores.has(configPath)) memoryStores.set(configPath, new ReservationStore(null));
  return memoryStores.get(configPath);
}

export function clearCaches() {
  eligibilityCache.clear();
  memoryStores.clear();
  storeLocks.clear();
}

async function collectRemote(host) {
  const timeoutMs = host.t3TimeoutMs ?? 20000;
  const collector = await readFile(new URL('./collector.mjs', import.meta.url), 'utf8');
  const code = collector + '\ntry { console.log(JSON.stringify(await collectLocal(' + JSON.stringify({ baseDir: host.baseDir, sessionFile: host.sessionFile, timeoutMs }) + '))); } catch { console.error("Remote T3 read failed; check service and read-only session"); process.exitCode = 1; }';
  return new Promise((resolve, reject) => {
    const child = execFile('ssh', ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=5', host.ssh, 'node', '--input-type=module'], { timeout: timeoutMs + 10000, maxBuffer: 4 * 1024 * 1024 }, (error, stdout) => {
      if (error) reject(new Error('Remote host read failed; check SSH, T3 and its read-only session'));
      else { try { resolve(JSON.parse(stdout)); } catch { reject(new Error('Invalid remote T3 response')); } }
    });
    child.stdin.on('error', () => {});
    child.stdin.end(code);
  });
}

async function collectT3Host(host, cacheTtlMs, now) {
  const cacheKey = `${host.environmentId}:${host.t3Origin ?? host.ssh ?? host.baseDir ?? ''}:${host.sessionFile}`;
  const cached = cacheTtlMs > 0 ? eligibilityCache.get(cacheKey) : null;
  if (cached && now - cached.cachedAt < cacheTtlMs) {
    return cached.snapshot;
  }
  const timeoutMs = host.t3TimeoutMs ?? 20000;
  const snapshot = host.t3Origin
    ? await collectLocal({ sessionFile: host.sessionFile, origin: host.t3Origin, timeoutMs })
    : host.ssh
      ? await collectRemote(host)
      : await collectLocal({ sessionFile: host.sessionFile, baseDir: host.baseDir, timeoutMs });
  if (snapshot.environmentId !== host.environmentId) throw new Error('Host identity does not match configuration');
  resourcesSchema.parse(snapshot.resources);
  const entry = { ...snapshot, label: host.label, receivedAt: Date.now() };
  if (cacheTtlMs > 0) eligibilityCache.set(cacheKey, { cachedAt: Date.now(), snapshot: entry });
  return entry;
}

function resolveConfigPath(configPath) {
  return configPath ?? process.env.T3_PLACEMENT_CONFIG ?? join(homedir(), '.config/t3-placement-mcp/config.json');
}

export async function choose(input, configPath) {
  const resolvedConfigPath = resolveConfigPath(configPath);
  input = inputSchema.parse(input);
  const config = configSchema.parse(JSON.parse(await readFile(resolvedConfigPath, 'utf8')));
  const preferences = preferencesSchema.parse(JSON.parse(await readFile(config.preferencesFile, 'utf8')));
  if (!preferences.loadBalancingEnabled) return choosePlacement(input, preferences, [], config.localEnvironmentId);

  const now = Date.now();
  const anyNicely = config.hosts.some(h => Boolean(h.nicelyStatusUrl));
  const shouldReserve = input.reserve ?? (Boolean(config.reservationsFile) || anyNicely);
  const store = shouldReserve ? getReservationStore(resolvedConfigPath, config.reservationsFile) : null;

  const hosts = await Promise.all(config.hosts.map(async host => {
    const needsSenderCap = input.isolation === 'worktree' && (input.dispatchMode ?? 'delegate_task') !== 'sub_coordinator' && host.environmentId === config.localEnvironmentId;
    if ((preferences.loadBalancingWeights[host.environmentId] ?? 50) === 0 && !needsSenderCap) {
      return { ...host, error: 'manual-only weight' };
    }
    const cacheTtlMs = host.nicelyStatusUrl ? (config.eligibilityCacheTtlMs ?? 60_000) : (config.eligibilityCacheTtlMs ?? 0);
    const [t3Result, nicelyResult] = await Promise.all([
      collectT3Host(host, cacheTtlMs, now).then(
        value => ({ ok: true, value }),
        error => ({ ok: false, error }),
      ),
      host.nicelyStatusUrl
        ? fetchNicelyStatus(host.nicelyStatusUrl).then(
            value => ({ ok: true, value: { ...value, receivedAt: Date.now() } }),
            error => ({ ok: false, error }),
          )
        : Promise.resolve(null),
    ]);

    if (!t3Result.ok) {
      const error = t3Result.error;
      return {
        environmentId: host.environmentId,
        label: host.label,
        error: error instanceof z.ZodError ? 'Invalid T3 resource snapshot' : typeof error.code === 'string' ? 'T3 state or credential file unavailable' : error.message,
      };
    }

    let hostEntry = { ...t3Result.value };
    if (nicelyResult) {
      if (nicelyResult.ok) {
        hostEntry.nicely = nicelyResult.value;
      } else {
        hostEntry.nicelyError = nicelyResult.error.message;
        // Refresh T3 resources if eligibility came from cache so T3 fallback is never stale.
        if (cacheTtlMs > 0 && Date.now() - hostEntry.receivedAt > 10_000) {
          try { hostEntry = { ...(await collectT3Host(host, 0, Date.now())), nicelyError: nicelyResult.error.message }; } catch {}
        }
      }
    }
    return hostEntry;
  }));

  const lockKey = config.reservationsFile ?? resolvedConfigPath;
  return withStoreLock(lockKey, async () => {
    const evalNow = Date.now();
    const activeThreadsByHost = new Map();
    for (const h of hosts) {
      if (Array.isArray(h.nicely?.active_threads) && h.nicely.active_threads.length > 0) {
        activeThreadsByHost.set(h.environmentId, new Set(h.nicely.active_threads));
      }
    }

    const pendingDemandByHost = store
      ? await store.pendingDemandByHost({ now: evalNow, activeThreadsByHost })
      : new Map();

    const decision = choosePlacement(input, preferences, hosts, config.localEnvironmentId, evalNow, {
      pendingDemandByHost,
      scoringConfig: config.scoringConfig,
    });

    if (decision.status === 'selected' && store) {
      const workload = input.workload ?? (input.isolation === 'worktree' ? 'build' : 'light');
      const estimates = {
        build: { ...DEFAULT_WORKLOAD_ESTIMATES.build, ...(config.workloadEstimates?.build ?? {}) },
        light: { ...DEFAULT_WORKLOAD_ESTIMATES.light, ...(config.workloadEstimates?.light ?? {}) },
      };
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
  });
}

export async function confirmPlacement(input, configPath) {
  const resolvedConfigPath = resolveConfigPath(configPath);
  const parsed = confirmInputSchema.parse(input);
  const config = configSchema.parse(JSON.parse(await readFile(resolvedConfigPath, 'utf8')));
  const lockKey = config.reservationsFile ?? resolvedConfigPath;
  return withStoreLock(lockKey, () => getReservationStore(resolvedConfigPath, config.reservationsFile).confirm(parsed));
}

export async function releasePlacement(input, configPath) {
  const resolvedConfigPath = resolveConfigPath(configPath);
  const parsed = releaseInputSchema.parse(input);
  const config = configSchema.parse(JSON.parse(await readFile(resolvedConfigPath, 'utf8')));
  const lockKey = config.reservationsFile ?? resolvedConfigPath;
  return withStoreLock(lockKey, () => getReservationStore(resolvedConfigPath, config.reservationsFile).release(parsed));
}
