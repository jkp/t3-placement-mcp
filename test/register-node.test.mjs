import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mergeConfig, sessionState } from '../scripts/register-node.mjs';

const mac = { label: 'mac', environmentId: 'mac', cockpit: true, localNicelyStatusUrl: 'http://127.0.0.1:9448/v1/status' };
const w1 = { label: 'w1', environmentId: 'w1', ssh: 'w1', t3Origin: 'https://w1.ts.net:9443', nicelyStatusUrl: 'https://w1.ts.net:9448/v1/status' };
const w2 = { label: 'w2', environmentId: 'w2', ssh: 'w2', t3Origin: 'https://w2.ts.net:3801' };
const weights = { enabled: true, weights: { w1: 70 } };

test('workers read every worker but never the cockpit, which only it can target', () => {
  const worker = mergeConfig(null, w2, [mac, w1, w2], '/home/w', weights);
  assert.deepEqual(worker.hosts.map(h => h.environmentId).sort(), ['w1', 'w2']);
  assert.deepEqual(worker.loadBalancing, weights);
  assert.equal(worker.hosts.find(h => h.environmentId === 'w2').t3Origin, undefined, 'own T3 is read locally');
  const cockpit = mergeConfig({ localEnvironmentId: 'mac', preferencesFile: '/p', hosts: [] }, mac, [mac, w1, w2], '/Users/m', weights);
  assert.deepEqual(cockpit.hosts.find(h => h.environmentId === 'mac').reachableFrom, ['mac']);
  assert.equal(cockpit.loadBalancing, undefined, 'the cockpit keeps reading its live client settings');
});

test('rerunning changes nothing and keeps settings and hosts the fleet does not name', () => {
  const existing = { localEnvironmentId: 'w1', scoringConfig: { localPreferenceFactor: 2 }, hosts: [{ environmentId: 'old', label: 'old', sessionFile: '/s' }] };
  const once = mergeConfig(existing, w1, [mac, w1, w2], '/home/w', weights);
  assert.deepEqual(once.scoringConfig, existing.scoringConfig);
  assert.ok(once.hosts.some(h => h.environmentId === 'old'));
  assert.deepEqual(mergeConfig(once, w1, [mac, w1, w2], '/home/w', weights), once);
  assert.throws(() => mergeConfig(existing, w2, [mac, w1, w2], '/home/w', weights), /does not match/);
});

test('sessions are renewed once fewer than 7 days remain, or when their expiry is unreadable', () => {
  const day = 24 * 3600_000, now = Date.parse('2027-01-01T00:00:00Z');
  const at = ms => ({ scopes: ['orchestration:read'], token: 't', expiresAt: new Date(now + ms).toISOString() });
  assert.equal(sessionState(at(30 * day), now), 'valid');
  assert.equal(sessionState(at(7 * day + 60_000), now), 'valid');
  assert.equal(sessionState(at(7 * day - 60_000), now), 'expiring');
  assert.equal(sessionState(at(-day), now), 'expiring');
  assert.equal(sessionState({ ...at(30 * day), expiresAt: undefined }, now), 'expiring');
  assert.equal(sessionState({ ...at(30 * day), scopes: ['orchestration:write'] }, now), 'invalid');
});

test('sessionState gives the same answers when built from its own source text, as each reader builds it', () => {
  const fromSource = new Function(`return ${sessionState}`)();
  const now = Date.parse('2027-01-01T00:00:00Z');
  for (const session of [
    { scopes: ['orchestration:read'], token: 't', expiresAt: '2027-02-01T00:00:00Z' },
    { scopes: ['orchestration:read'], token: 't', expiresAt: '2027-01-03T00:00:00Z' },
    { scopes: ['orchestration:write'], token: 't', expiresAt: '2027-02-01T00:00:00Z' },
  ]) assert.equal(fromSource(session, now), sessionState(session, now));
});
