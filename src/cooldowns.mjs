import { randomUUID } from 'node:crypto';
import { ReservationStore } from './reservations.mjs';

export const DEFAULT_COOLDOWN_MS = 60 * 60 * 1000;
// A mistyped `until` must not park a provider for months.
export const MAX_COOLDOWN_MS = 7 * 24 * 60 * 60 * 1000;

// Launch-failure cooldowns reuse the reservation store's locking, atomic writes and expiry pruning.
export class CooldownStore extends ReservationStore {
  async report({ providerInstanceId, model, environmentId = null, reason, until, now = Date.now() }) {
    const expiresAt = until === undefined ? now + DEFAULT_COOLDOWN_MS : Date.parse(until);
    if (!Number.isFinite(expiresAt) || expiresAt <= now) throw new Error('until must be a future timestamp');
    const clamped = Math.min(expiresAt, now + MAX_COOLDOWN_MS);
    return this.withLock(async () => {
      const entries = this._prune(await this._load(), now);
      const entry = { id: randomUUID(), providerInstanceId, model, environmentId, reason, createdAt: now, expiresAt: clamped };
      entries.push(entry);
      await this._save(entries);
      return entry;
    });
  }

  // Lock-free and read-only: writes replace the file atomically, and `report` prunes, so a reader
  // never needs the lock and works on a read-only or missing state dir.
  async active(now = Date.now()) {
    return this._prune(await this._load(), now);
  }
}

export function activeCooldown(cooldowns, { providerInstanceId, model, environmentId }) {
  return cooldowns?.find(c => c.providerInstanceId === providerInstanceId && c.model === model && (!c.environmentId || c.environmentId === environmentId));
}
