import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildWatchCommand,
  findWatch,
  hasPendingChecks,
  parseWatchArgs,
} from '../src/t3-pr-watch.mjs';

const URL_IN = 'https://GitHub.com/jkp/coord/pull/101/';

test('parseWatchArgs reads the thread, PR and until from argv', () => {
  const args = parseWatchArgs(['--thread', ' mcp:abc ', '--url', URL_IN, '--until', 'merged']);
  assert.equal(args.threadId, 'mcp:abc');
  assert.equal(args.until, 'merged');
  assert.deepEqual(
    { host: args.pr.host, repository: args.pr.repository, number: args.pr.number },
    { host: 'github.com', repository: 'jkp/coord', number: 101 },
  );
  assert.equal(new URL(args.pr.url).pathname, '/jkp/coord/pull/101');
  assert.equal(parseWatchArgs(['--thread', 't', '--url', URL_IN]).until, undefined);
});

test('parseWatchArgs rejects bad input', () => {
  for (const argv of [
    [],
    ['--thread', 't'],
    ['--url', URL_IN],
    ['--thread', '  ', '--url', URL_IN],
    ['--thread', 't', '--url', URL_IN, '--until', 'forever'],
    ['--thread', 't', '--url', URL_IN, '--bogus'],
    ['--thread', 't', '--url', URL_IN, 'extra'],
    ['--thread', 't', '--url', 'https://github.com/jkp/coord/issues/101'],
    ['--thread', 't', '--url', 'https://github.com/jkp/coord/pull/0'],
    ['--thread', 't', '--url', 'http://github.com/jkp/coord/pull/1'],
    ['--thread', 't', '--url', 'not a url'],
  ]) {
    assert.throws(() => parseWatchArgs(argv), Error, JSON.stringify(argv));
  }
});

test('hasPendingChecks covers check runs and commit statuses', () => {
  const done = { __typename: 'CheckRun', status: 'COMPLETED', conclusion: 'SUCCESS' };
  const ok = { __typename: 'StatusContext', state: 'SUCCESS' };
  assert.equal(hasPendingChecks(undefined), false);
  assert.equal(hasPendingChecks([done, ok]), false);
  assert.equal(hasPendingChecks([done, { __typename: 'CheckRun', status: 'IN_PROGRESS' }]), true);
  assert.equal(hasPendingChecks([ok, { __typename: 'StatusContext', state: 'PENDING' }]), true);
  // A failure outranks checks still running, as in T3's own checks state.
  const running = { __typename: 'CheckRun', status: 'IN_PROGRESS' };
  assert.equal(hasPendingChecks([running, { __typename: 'CheckRun', status: 'COMPLETED', conclusion: 'FAILURE' }]), false);
  assert.equal(hasPendingChecks([running, { __typename: 'StatusContext', state: 'ERROR' }]), false);
  assert.equal(hasPendingChecks([running, { __typename: 'CheckRun', status: 'COMPLETED', conclusion: 'SKIPPED' }]), true);
});

test('buildWatchCommand targets the given thread and PR, passing until and checksPending through', () => {
  const { threadId, pr } = parseWatchArgs(['--thread', 'mcp:abc', '--url', URL_IN]);
  const command = buildWatchCommand({ threadId, pr, until: 'merged', checksPending: true });
  assert.equal(command.threadId, threadId);
  assert.deepEqual(
    [command.host, command.repository, command.number, command.link.url],
    [pr.host, pr.repository, pr.number, pr.url],
  );
  assert.equal(command.until, 'merged');
  assert.equal(command.checksPending, true);
  const bare = buildWatchCommand({ threadId, pr });
  assert.equal(bare.until, undefined);
  assert.equal(bare.checksPending, undefined);
});

test('findWatch finds only an active, visible watch on the same PR', () => {
  const { pr } = parseWatchArgs(['--thread', 't', '--url', URL_IN]);
  const watch = { startedAt: '2026-12-18T12:00:00.000Z' };
  const link = { host: 'github.com', repository: 'JKP/Coord', number: 101, source: 'agent', watch };
  assert.equal(findWatch({ pullRequests: [link] }, pr), watch);
  for (const other of [
    { ...link, watch: undefined },
    { ...link, source: 'stack-dismissed' },
    { ...link, number: 102 },
    { ...link, repository: 'jkp/other' },
  ]) {
    assert.equal(findWatch({ pullRequests: [other] }, pr), undefined, JSON.stringify(other));
  }
  assert.equal(findWatch(undefined, pr), undefined);
});
