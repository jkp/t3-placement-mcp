import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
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

test('sessionState gives the same answers when rebuilt from its source text, as each remote host rebuilds it', () => {
  const fromSource = new Function(`return ${sessionState}`)();
  const now = Date.parse('2027-01-01T00:00:00Z');
  for (const session of [
    { scopes: ['orchestration:read'], token: 't', expiresAt: '2027-02-01T00:00:00Z' },
    { scopes: ['orchestration:read'], token: 't', expiresAt: '2027-01-03T00:00:00Z' },
    { scopes: ['orchestration:write'], token: 't', expiresAt: '2027-02-01T00:00:00Z' },
  ]) assert.equal(fromSource(session, now), sessionState(session, now));
});

test('integration: a session token reaches the reader only on stdin, a failed command never echoes its output, and an unreachable reader does not stop the others', async t => {
  const root = await mkdtemp(join(tmpdir(), 'register-node-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const bin = join(root, 'bin'), home = join(root, 'home'), argvLog = join(root, 'argv.log');
  await mkdir(bin);
  await mkdir(join(home, '.config/t3-placement-mcp'), { recursive: true });
  const token = 'tok-3f9a1c7e5b';
  const session = JSON.stringify({ scopes: ['orchestration:read'], token, expiresAt: '2099-01-01T00:00:00Z' });
  await writeFile(join(bin, 't3'), `#!/bin/sh\necho "t3 $*" >> "${argvLog}"\necho '${session}'\nexit "\${T3_EXIT:-0}"\n`, { mode: 0o755 });
  await writeFile(join(bin, 'ssh'), `#!/bin/sh\necho "ssh $*" >> "${argvLog}"\nfor last; do :; done\ncase "$last" in mise*) exit 255;; esac\nexec sh -c "$last"\n`, { mode: 0o755 });
  await writeFile(join(bin, 'mise'), `#!/bin/sh\necho "mise $*" >> "${argvLog}"\nwhile [ "$1" != "--" ]; do shift; done\nshift\nshift\nexec "${process.execPath}" "$@"\n`, { mode: 0o755 });
  await writeFile(join(home, 'prefs.json'), JSON.stringify({ loadBalancingEnabled: true, loadBalancingWeights: {} }));
  await writeFile(join(home, '.config/t3-placement-mcp/config.json'), JSON.stringify({ localEnvironmentId: 'mac', preferencesFile: join(home, 'prefs.json'), hosts: [] }));
  const fleet = join(root, 'fleet.json');
  await writeFile(fleet, JSON.stringify({ nodes: [{ label: 'w1', environmentId: 'w1', ssh: 'w1', t3Origin: 'https://w1.example:9443' }, { label: 'mac', environmentId: 'mac', cockpit: true }] }));
  const registerNode = fileURLToPath(new URL('../scripts/register-node.mjs', import.meta.url));
  const runRegister = t3Exit => new Promise(resolve => execFile(process.execPath, [registerNode, '--fleet', fleet], {
    env: { ...process.env, HOME: home, PATH: `${bin}:${process.env.PATH}`, T3_EXIT: String(t3Exit) },
  }, (error, stdout, stderr) => resolve({ code: error?.code ?? 0, output: stdout + stderr })));

  const failed = await runRegister(1);
  assert.equal(failed.code, 1);
  assert.match(failed.output, /t3 auth failed/);
  assert.ok(!failed.output.includes(token));

  const ok = await runRegister(0);
  assert.equal(ok.code, 1);
  assert.match(ok.output, /^w1: /m);
  for (const name of ['session.json', 'w1-session.json']) {
    assert.equal(JSON.parse(await readFile(join(home, '.local/state/t3-placement-mcp', name), 'utf8')).token, token);
  }
  assert.ok(!ok.output.includes(token));
  assert.ok(!(await readFile(argvLog, 'utf8')).includes(token));
});
