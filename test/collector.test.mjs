import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fixture } from './fixture.mjs';
import { collectLocal } from '../src/collector.mjs';
import { writeFile } from 'node:fs/promises';

test('integration: reads T3 APIs with a dedicated read-only session without returning credentials', async t => {
  const f = await fixture(t);
  const host = await collectLocal({ sessionFile: f.sessionFile, baseDir: f.root });
  assert.equal(host.environmentId, 'local');
  assert.equal(host.projects[0].repository, 'github.com/example/app');
  assert.equal(host.resources.cpuCount, 8);
  assert.deepEqual(host.providers[0].models, ['opus', 'opus-alias']);
  assert.deepEqual(host.providers[0].usageLimits.windows.map(w => [w.id, w.usedPercent, w.resetsAt]), [['five_hour', 42, '2030-01-01T00:00:00.000Z']]);
  assert.ok(!JSON.stringify(host).includes('synthetic-token'));
});

test('integration: reports each project\'s newest worktree provisioning failure and newest new worktree', async t => {
  const failed = (id, latestRunRequestedAt, lastErrorCode = 'workspace_preparation_failed', projectId = 'project') => ({ id, projectId, lastErrorCode, latestRunRequestedAt, status: 'failed' });
  const worktree = (createdAt, worktreePath, projectId = 'project') => ({ projectId, createdAt, worktreePath, lastErrorCode: null });
  const f = await fixture(t, { threads: [
    failed('a', '2026-12-20T05:33:59.256Z'),
    failed('b', '2026-12-20T08:39:04.187Z'),
    failed('c', '2026-12-20T09:00:00.000Z', 'usageLimitExceeded'),
    failed('d', '2026-12-20T10:00:00.000Z', 'workspace_preparation_failed', 'other-project'),
    worktree('2026-12-20T07:00:00.000Z', '/wt/one'),
    // A subagent created later in an older worktree is not a new worktree.
    worktree('2026-12-20T11:00:00.000Z', '/wt/old'),
    worktree('2026-12-20T06:00:00.000Z', '/wt/old'),
    worktree('2026-12-20T12:00:00.000Z', '/wt/other', 'other-project'),
  ] });
  const host = await collectLocal({ sessionFile: f.sessionFile, baseDir: f.root });
  assert.equal(host.projects[0].provisionFailedAt, Date.parse('2026-12-20T08:39:04.187Z'));
  assert.equal(host.projects[0].provisionFailedThreadId, 'b');
  assert.equal(host.projects[0].provisionedAt, Date.parse('2026-12-20T07:00:00.000Z'));
});

test('integration: RPC failure does not expose the credential', async t => {
  const f = await fixture(t, { failConfig: true });
  await assert.rejects(collectLocal({ sessionFile: f.sessionFile, baseDir: f.root }), /RPC rejected/);
});

test('integration: rejects expired or overprivileged credentials before connecting', async t => {
  const f = await fixture(t);
  for (const session of [
    { token: 'synthetic-token', scopes: ['orchestration:read', 'filesystem:write'], expiresAt: new Date(Date.now()+60000).toISOString() },
    { token: 'synthetic-token', scopes: ['orchestration:read'], expiresAt: '2000-01-01T00:00:00Z' },
  ]) {
    await writeFile(f.sessionFile, JSON.stringify(session));
    await assert.rejects(collectLocal({ sessionFile: f.sessionFile, baseDir: f.root }), /read-only session/);
  }
});

test('integration: verifies server-granted scopes rather than trusting credential-file metadata', async t => {
  const f = await fixture(t, { actualScopes: ['orchestration:read', 'filesystem:write'] });
  await assert.rejects(collectLocal({ sessionFile: f.sessionFile, baseDir: f.root }), /read-only session/);
});

test('integration: connects directly via explicit origin without reading baseDir, and rejects remote cleartext http', async t => {
  const f = await fixture(t);
  const host = await collectLocal({ sessionFile: f.sessionFile, origin: f.origin });
  assert.equal(host.environmentId, 'local');
  assert.equal(host.projects[0].repository, 'github.com/example/app');
  await assert.rejects(collectLocal({ sessionFile: f.sessionFile, origin: 'http://orchestra.home:3773' }), /https: or a loopback http:/);
});
