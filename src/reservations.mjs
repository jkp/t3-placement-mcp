import { readFile, writeFile, rename, mkdir, open, unlink, stat } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { dirname } from 'node:path';

export const DEFAULT_WORKLOAD_ESTIMATES = {
  build: { cpus: 2.5, memMb: 3072, ttlMs: 15 * 60 * 1000 },
  light: { cpus: 0.5, memMb: 512, ttlMs: 5 * 60 * 1000 },
};

const inProcessQueues = new Map();
const DEFAULT_LOCK_STALE_MS = 15_000;
const DEFAULT_LOCK_WAIT_MS = 5_000;

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function withInProcessQueue(key, fn) {
  const prev = inProcessQueues.get(key) ?? Promise.resolve();
  const next = prev.then(fn, fn);
  inProcessQueues.set(key, next.catch(() => {}));
  return next;
}

async function acquireFileLock(lockPath, { staleMs = DEFAULT_LOCK_STALE_MS, waitMs = DEFAULT_LOCK_WAIT_MS } = {}) {
  await mkdir(dirname(lockPath), { recursive: true, mode: 0o700 });
  const deadline = Date.now() + waitMs;
  const token = `${process.pid}:${randomUUID()}`;

  while (true) {
    try {
      const handle = await open(lockPath, 'wx', 0o600);
      try {
        await handle.writeFile(JSON.stringify({ pid: process.pid, token, createdAt: Date.now() }) + '\n');
      } finally {
        await handle.close();
      }
      return async () => {
        try {
          const current = await readFile(lockPath, 'utf8');
          if (current.includes(token)) await unlink(lockPath);
        } catch (error) {
          if (error?.code !== 'ENOENT') {
            try { await unlink(lockPath); } catch {}
          }
        }
      };
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error;
      // Constraint: rename is atomic, so only one waiter takes a stale lock; unlinking it directly could
      // delete a lock another waiter has just created.
      try {
        const info = await stat(lockPath);
        if (Date.now() - info.mtimeMs > staleMs) {
          const stalePath = `${lockPath}.stale.${process.pid}.${randomUUID()}`;
          await rename(lockPath, stalePath).then(() => unlink(stalePath).catch(() => {})).catch(() => {});
          continue;
        }
      } catch (statError) {
        if (statError?.code === 'ENOENT') continue;
      }
      if (Date.now() >= deadline) {
        throw new Error('Timed out waiting for reservation store lock');
      }
      await sleep(10 + Math.floor(Math.random() * 20));
    }
  }
}

export function effectiveReservationFactor(entry, now) {
  const ttl = entry.expiresAt - entry.createdAt;
  if (ttl <= 0 || now >= entry.expiresAt) return 0;
  const elapsed = Math.max(0, now - entry.createdAt);
  const half = ttl * 0.5;
  if (elapsed <= half) return 1;
  return Math.max(0, (entry.expiresAt - now) / (ttl - half));
}

export class ReservationStore {
  constructor(filePath = null, lockOptions = {}) {
    this.filePath = filePath;
    this.lockOptions = lockOptions;
    this._memory = [];
    this._lockedDepth = 0;
  }

  async withLock(fn) {
    if (this._lockedDepth > 0) {
      return fn(this);
    }
    const queueKey = this.filePath ?? this;
    return withInProcessQueue(queueKey, async () => {
      const releaseFileLock = this.filePath
        ? await acquireFileLock(`${this.filePath}.lock`, this.lockOptions)
        : null;
      this._lockedDepth += 1;
      try {
        return await fn(this);
      } finally {
        this._lockedDepth -= 1;
        if (releaseFileLock) await releaseFileLock();
      }
    });
  }

  async _load() {
    if (!this.filePath) return this._memory.map(e => ({ ...e }));
    let raw;
    try {
      raw = await readFile(this.filePath, 'utf8');
    } catch (error) {
      if (error?.code === 'ENOENT') return [];
      throw new Error(`Reservation store unreadable (${error?.code ?? 'IO_ERROR'})`);
    }
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new Error('Reservation store contains corrupt JSON');
    }
    if (!Array.isArray(parsed)) {
      throw new Error('Reservation store must contain a JSON array');
    }
    return parsed;
  }

  async _save(entries) {
    if (!this.filePath) {
      this._memory = entries.map(e => ({ ...e }));
      return;
    }
    await mkdir(dirname(this.filePath), { recursive: true, mode: 0o700 });
    const tmp = `${this.filePath}.${process.pid}.${randomUUID()}.tmp`;
    await writeFile(tmp, JSON.stringify(entries, null, 2) + '\n', { mode: 0o600 });
    await rename(tmp, this.filePath);
  }

  _prune(entries, now, activeThreadsByHost = null) {
    return entries.filter(entry => {
      if (!entry || typeof entry.expiresAt !== 'number' || now >= entry.expiresAt) return false;
      if (entry.threadId && activeThreadsByHost) {
        const active = activeThreadsByHost.get(entry.environmentId);
        if (active && active.has(entry.threadId)) return false;
      }
      return true;
    });
  }

  async pendingDemandByHost({ now = Date.now(), activeThreadsByHost = null } = {}) {
    return this.withLock(async () => {
      const raw = await this._load();
      const active = this._prune(raw, now, activeThreadsByHost);
      if (active.length !== raw.length) await this._save(active);
      const totals = new Map();
      for (const entry of active) {
        const factor = effectiveReservationFactor(entry, now);
        if (factor <= 0) continue;
        const prev = totals.get(entry.environmentId) ?? { cpus: 0, memMb: 0, count: 0 };
        totals.set(entry.environmentId, {
          cpus: prev.cpus + entry.cpus * factor,
          memMb: prev.memMb + entry.memMb * factor,
          count: prev.count + 1,
        });
      }
      return totals;
    });
  }

  async reserve({ environmentId, workload = 'build', cpus, memMb, ttlMs, repository, now = Date.now(), estimates = DEFAULT_WORKLOAD_ESTIMATES }) {
    return this.withLock(async () => {
      const defaults = estimates[workload] ?? DEFAULT_WORKLOAD_ESTIMATES[workload] ?? DEFAULT_WORKLOAD_ESTIMATES.build;
      const entry = {
        id: randomUUID(),
        environmentId,
        workload,
        cpus: cpus ?? defaults.cpus,
        memMb: memMb ?? defaults.memMb,
        repository: repository ?? null,
        threadId: null,
        createdAt: now,
        expiresAt: now + (ttlMs ?? defaults.ttlMs),
      };
      const entries = this._prune(await this._load(), now);
      entries.push(entry);
      await this._save(entries);
      return entry;
    });
  }

  async confirm({ reservationId, threadId, now = Date.now() }) {
    return this.withLock(async () => {
      const entries = this._prune(await this._load(), now);
      const found = entries.find(e => e.id === reservationId);
      if (!found) return { confirmed: false, reason: 'reservation not found or already expired' };
      found.threadId = threadId;
      found.confirmedAt = now;
      await this._save(entries);
      return { confirmed: true, reservationId: found.id, environmentId: found.environmentId, threadId: found.threadId, expiresAt: found.expiresAt };
    });
  }

  async release({ reservationId, now = Date.now() }) {
    return this.withLock(async () => {
      const entries = this._prune(await this._load(), now);
      const next = entries.filter(e => e.id !== reservationId);
      const released = next.length !== entries.length;
      if (released) await this._save(next);
      return { released, reservationId };
    });
  }
}
