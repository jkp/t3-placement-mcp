import { readFile, writeFile, rename, mkdir } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { dirname } from 'node:path';

export const DEFAULT_WORKLOAD_ESTIMATES = {
  build: { cpus: 2.5, memMb: 3072, ttlMs: 15 * 60 * 1000 },
  light: { cpus: 0.5, memMb: 512, ttlMs: 5 * 60 * 1000 },
};

export function effectiveReservationFactor(entry, now) {
  const ttl = entry.expiresAt - entry.createdAt;
  if (ttl <= 0 || now >= entry.expiresAt) return 0;
  const elapsed = Math.max(0, now - entry.createdAt);
  const half = ttl * 0.5;
  if (elapsed <= half) return 1;
  return Math.max(0, (entry.expiresAt - now) / (ttl - half));
}

export class ReservationStore {
  constructor(filePath = null) {
    this.filePath = filePath;
    this._memory = [];
  }

  async _load() {
    if (!this.filePath) return this._memory.map(e => ({ ...e }));
    try {
      const raw = await readFile(this.filePath, 'utf8');
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed : [];
    } catch (error) {
      if (error?.code === 'ENOENT') return [];
      return [];
    }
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
  }

  async reserve({ environmentId, workload = 'build', cpus, memMb, ttlMs, repository, now = Date.now(), estimates = DEFAULT_WORKLOAD_ESTIMATES }) {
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
  }

  async confirm({ reservationId, threadId, now = Date.now() }) {
    const entries = this._prune(await this._load(), now);
    const found = entries.find(e => e.id === reservationId);
    if (!found) return { confirmed: false, reason: 'reservation not found or already expired' };
    found.threadId = threadId;
    found.confirmedAt = now;
    await this._save(entries);
    return { confirmed: true, reservationId: found.id, environmentId: found.environmentId, threadId: found.threadId, expiresAt: found.expiresAt };
  }

  async release({ reservationId, now = Date.now() }) {
    const entries = this._prune(await this._load(), now);
    const next = entries.filter(e => e.id !== reservationId);
    const released = next.length !== entries.length;
    if (released) await this._save(next);
    return { released, reservationId };
  }
}
