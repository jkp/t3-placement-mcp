import { existsSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createProvisioningReporter } from '../src/fleet-report.mjs';
import { choose } from '../src/service.mjs';
import { fixture } from './fixture.mjs';

const at = iso => Date.parse(iso);
const snapshot = project => ({ label: 'dev-01.tail.ts.net', projects: [{ repository: 'github.com/jkp/coord', provisionFailedAt: null, provisionFailedThreadId: null, provisionedAt: null, ...project }] });

test('flags a new provisioning failure once, retries after a coord error, and clears it on a newer worktree', async () => {
  const calls = [];
  const logs = [];
  let fail = true;
  const report = createProvisioningReporter({
    run: async args => { calls.push(args.join(' ')); if (fail) throw Object.assign(new Error('exit 69'), { stderr: 'store unreachable' }); },
    log: message => logs.push(message),
  });
  const failure = { provisionFailedAt: at('2026-12-20T08:39:04.187Z'), provisionFailedThreadId: 'thread-b', provisionedAt: at('2026-12-20T07:00:00.000Z') };
  const flag = '--host dev-01 --failed checkout:jkp/coord=2026-12-20T08:39:04.187Z thread-b';

  await report(snapshot({}));
  await report(snapshot(failure));
  fail = false;
  await report(snapshot(failure));
  await report(snapshot(failure));
  assert.deepEqual(calls, [flag, flag]);
  assert.equal(logs.length, 1);

  await report(snapshot({}));
  await report(snapshot({ provisionedAt: at('2026-12-20T09:00:00.000Z') }));
  await report(snapshot({ provisionedAt: at('2026-12-20T09:00:00.000Z') }));
  assert.deepEqual(calls.slice(2), ['--host dev-01 --applied checkout:jkp/coord=ok']);
});

test('logs once and keeps retrying when coord predates fleet report --host', async () => {
  const logs = [];
  let calls = 0;
  const report = createProvisioningReporter({
    run: async () => { calls++; throw Object.assign(new Error('exit 2'), { stderr: "error: unexpected argument '--host' found" }); },
    log: message => logs.push(message),
  });
  const failure = snapshot({ provisionFailedAt: at('2026-12-20T08:39:04.187Z'), provisionFailedThreadId: 'thread-b' });
  await report(failure);
  await report(failure);
  assert.equal(calls, 2);
  assert.equal(logs.length, 1);
});

test('integration: placement returns without waiting for a slow coord report of a provisioning failure', { timeout: 10_000 }, async t => {
  const failed = { id: 'failed', projectId: 'project', lastErrorCode: 'workspace_preparation_failed', updatedAt: new Date().toISOString() };
  const f = await fixture(t, { threads: [failed] });
  const coord = join(f.root, 'coord'), called = join(f.root, 'called'), finished = join(f.root, 'finished');
  await writeFile(coord, `#!/bin/sh\ntouch "${called}"\nsleep 1\ntouch "${finished}"\n`, { mode: 0o755 });
  const savedCoordBin = process.env.COORD_BIN;
  process.env.COORD_BIN = coord;
  t.after(() => { if (savedCoordBin === undefined) delete process.env.COORD_BIN; else process.env.COORD_BIN = savedCoordBin; });
  const result = await choose({ repository: 'github.com/example/app', providerInstanceId: 'claudeAgent', model: 'opus', isolation: 'shared' }, f.configPath);
  assert.equal(result.status, 'selected');
  assert.equal(existsSync(finished), false);
  while (!existsSync(finished)) await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(existsSync(called), true);
});
