import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ReservationStore, effectiveReservationFactor } from '../src/reservations.mjs';

test('unit: reservation holds full weight for first half of TTL then decays linearly to zero', () => {
  const entry = { createdAt: 1000, expiresAt: 11_000, cpus: 2.5, memMb: 3072 };
  assert.equal(effectiveReservationFactor(entry, 1000), 1);
  assert.equal(effectiveReservationFactor(entry, 6000), 1);
  assert.equal(effectiveReservationFactor(entry, 8500), 0.5);
  assert.equal(effectiveReservationFactor(entry, 11_000), 0);
  assert.equal(effectiveReservationFactor(entry, 12_000), 0);
});

test('integration: reservation store persists with 0600 permissions, confirms, auto-releases on active_threads, and releases explicitly', async t => {
  const dir = await mkdtemp(join(tmpdir(), 't3-res-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'reservations.json');
  const store = new ReservationStore(file);

  const r1 = await store.reserve({ environmentId: 'orchestra', workload: 'build', now: 10_000 });
  const r2 = await store.reserve({ environmentId: 'tkol', workload: 'light', now: 10_000 });

  const fileStat = await stat(file);
  assert.equal(fileStat.mode & 0o077, 0);

  let pending = await store.pendingDemandByHost({ now: 11_000 });
  assert.equal(pending.get('orchestra').cpus, 2.5);
  assert.equal(pending.get('orchestra').memMb, 3072);
  assert.equal(pending.get('tkol').cpus, 0.5);
  assert.equal(pending.get('tkol').memMb, 512);

  // Confirm r1 with threadId and verify active_threads auto-releases it cleanly.
  const confirmed = await store.confirm({ reservationId: r1.id, threadId: 'thread:b2', now: 12_000 });
  assert.equal(confirmed.confirmed, true);

  pending = await store.pendingDemandByHost({
    now: 13_000,
    activeThreadsByHost: new Map([['orchestra', new Set(['thread:b2'])]]),
  });
  assert.equal(pending.has('orchestra'), false);
  assert.equal(pending.get('tkol').count, 1);

  // Explicit release clears r2 immediately.
  const released = await store.release({ reservationId: r2.id, now: 14_000 });
  assert.equal(released.released, true);
  pending = await store.pendingDemandByHost({ now: 14_000 });
  assert.equal(pending.size, 0);
});
