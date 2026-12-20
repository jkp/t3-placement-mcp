import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createProvisioningReporter } from '../src/fleet-report.mjs';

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

  // Once the failed thread drops out of the snapshot, nothing is re-sent. A worktree created after the failure still clears the flag, once.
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
