import { randomUUID } from 'node:crypto';
import { ReservationStore } from './reservations.mjs';

export const DEFAULT_COOLDOWN_MS = 60 * 60 * 1000;

// Launch-failure cooldowns reuse the reservation store's locking, atomic writes and expiry pruning.
export class CooldownStore extends ReservationStore {
  async report({ providerInstanceId, model, environmentId = null, reason, until, now = Date.now() }) {
    const expiresAt = until === undefined ? now + DEFAULT_COOLDOWN_MS : Date.parse(until);
    if (!Number.isFinite(expiresAt) || expiresAt <= now) throw new Error('until must be a future timestamp');
    return this.withLock(async () => {
      const entries = this._prune(await this._load(), now);
      const entry = { id: randomUUID(), providerInstanceId, model, environmentId, reason, createdAt: now, expiresAt };
      entries.push(entry);
      await this._save(entries);
      return entry;
    });
  }

  async active(now = Date.now()) {
    return this.withLock(async () => {
      const raw = await this._load();
      const entries = this._prune(raw, now);
      if (entries.length !== raw.length) await this._save(entries);
      return entries;
    });
  }
}

export function activeCooldown(cooldowns, { providerInstanceId, model, environmentId }) {
  return cooldowns?.find(c => c.providerInstanceId === providerInstanceId && c.model === model && (!c.environmentId || c.environmentId === environmentId));
}
