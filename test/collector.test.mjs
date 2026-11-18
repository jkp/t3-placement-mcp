import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fixture } from './fixture.mjs';
import { collectLocal } from '../src/collector.mjs';

test('integration: reads T3 APIs with a read-only session, then revokes it', async t => {
  const f = await fixture(t);
  const host = await collectLocal({ cli: f.cli, baseDir: f.root });
  assert.equal(host.environmentId, 'local');
  assert.equal(host.projects[0].repository, 'github.com/example/app');
  assert.equal(host.resources.cpuCount, 8);
  assert.deepEqual(host.providers[0].models, ['opus']);
  const calls = await f.calls();
  assert.deepEqual(calls[0].slice(0, 5), ['auth', 'session', 'issue', '--scope', 'orchestration:read']);
  assert.deepEqual(calls.at(-1), ['auth', 'session', 'revoke', 'synthetic-session']);
  assert.ok(!JSON.stringify(host).includes('synthetic-token'));
});

test('integration: RPC failure still revokes the credential', async t => {
  const f = await fixture(t, { failConfig: true });
  await assert.rejects(collectLocal({ cli: f.cli, baseDir: f.root }), /RPC rejected/);
  assert.deepEqual((await f.calls()).at(-1), ['auth', 'session', 'revoke', 'synthetic-session']);
});
