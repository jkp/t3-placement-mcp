import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { chmod, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { ReservationStore, effectiveReservationFactor } from '../src/reservations.mjs';
import { CooldownStore, activeCooldown } from '../src/cooldowns.mjs';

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

test('integration: corrupt JSON in reservations file throws instead of silently wiping state', async t => {
  const dir = await mkdtemp(join(tmpdir(), 't3-res-corrupt-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'reservations.json');
  await writeFile(file, '{not valid json', { mode: 0o600 });
  const store = new ReservationStore(file);
  await assert.rejects(() => store.pendingDemandByHost(), /corrupt JSON/i);
  assert.equal(await readFile(file, 'utf8'), '{not valid json');
});

test('integration: two separate child processes reserving concurrently preserve all 20 entries', async t => {
  const dir = await mkdtemp(join(tmpdir(), 't3-res-mp-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'reservations.json');
  const modUrl = pathToFileURL(new URL('../src/reservations.mjs', import.meta.url).pathname).href;

  const workerScript = `
    import { ReservationStore } from ${JSON.stringify(modUrl)};
    const store = new ReservationStore(${JSON.stringify(file)});
    const workerId = process.argv[1];
    await Promise.all(Array.from({ length: 10 }, (_, i) =>
      store.reserve({ environmentId: 'orchestra', workload: 'build', repository: workerId + ':' + i })
    ));
  `;

  const runWorker = id => new Promise((resolve, reject) => {
    execFile(process.execPath, ['--input-type=module', '-e', workerScript, id], (error, stdout, stderr) => {
      if (error) reject(new Error(`worker ${id} failed: ${stderr || error.message}`));
      else resolve(stdout);
    });
  });

  await Promise.all([runWorker('p1'), runWorker('p2')]);

  const saved = JSON.parse(await readFile(file, 'utf8'));
  assert.equal(saved.length, 20);
  const repos = new Set(saved.map(e => e.repository));
  assert.equal(repos.size, 20);
});

test('integration: cooldowns persist 0600, default to a bounded window, honour until, and are pruned once expired', async t => {
  const dir = await mkdtemp(join(tmpdir(), 't3-cool-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'cooldowns.json');
  const store = new CooldownStore(file);
  const target = { providerInstanceId: 'codex', model: 'm' };

  await store.report({ ...target, reason: 'stuck in starting', now: 1000 });
  await store.report({ providerInstanceId: 'codex', model: 'other', environmentId: 'orchestra', reason: 'usage_limit', until: new Date(5000).toISOString(), now: 1000 });
  assert.equal((await stat(file)).mode & 0o077, 0);
  await assert.rejects(store.report({ ...target, reason: 'x', until: new Date(500).toISOString(), now: 1000 }), /future/);

  const early = await store.active(2000);
  assert.equal(early.length, 2);
  assert.ok(activeCooldown(early, { ...target, environmentId: 'tkol' }));
  assert.ok(activeCooldown(early, { providerInstanceId: 'codex', model: 'other', environmentId: 'orchestra' }));
  assert.equal(activeCooldown(early, { providerInstanceId: 'codex', model: 'other', environmentId: 'tkol' }), undefined);

  assert.deepEqual((await store.active(6000)).map(c => c.model), ['m']);
  assert.equal(JSON.parse(await readFile(file, 'utf8')).length, 2, 'reads leave the file alone');
  await store.report({ providerInstanceId: 'codex', model: 'next', reason: 'x', now: 6000 });
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')).map(c => c.model), ['m', 'next'], 'the next write prunes the expired entry');
  assert.deepEqual(await store.active(1000 + 24 * 3600 * 1000), []);

  const far = await store.report({ ...target, reason: 'typo', until: '2999-01-01T00:00:00Z', now: 1000 });
  assert.ok(far.expiresAt < Date.parse('2999-01-01T00:00:00Z'));
  assert.deepEqual(await store.active(1000 + 30 * 24 * 3600 * 1000), []);
});

test('integration: reading cooldowns takes no lock and writes nothing, so a missing or read-only state dir reads as empty', async t => {
  const dir = await mkdtemp(join(tmpdir(), 't3-cool-'));
  t.after(async () => { await chmod(dir, 0o700); await rm(dir, { recursive: true, force: true }); });
  assert.deepEqual(await new CooldownStore(join(dir, 'missing', 'cooldowns.json')).active(1000), []);
  await assert.rejects(stat(join(dir, 'missing')), { code: 'ENOENT' });
  await chmod(dir, 0o500);
  assert.deepEqual(await new CooldownStore(join(dir, 'cooldowns.json')).active(1000), []);
});
