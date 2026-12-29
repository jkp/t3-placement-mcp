import { createServer } from 'node:http';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import { WebSocketServer } from 'ws';
import {
  buildWatchCommand,
  findWatch,
  hasPendingChecks,
  main,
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

test('integration: a session minted after the deadline dispatches no watch and is revoked', { timeout: 15_000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 't3-pr-watch-'));
  const bin = join(root, 'bin');
  await mkdir(bin);
  await mkdir(join(root, 'userdata'));
  const frames = [];
  const minting = Promise.withResolvers(), releaseMint = Promise.withResolvers();
  const revoked = Promise.withResolvers(), socketClosed = Promise.withResolvers();
  const server = createServer(async (req, res) => {
    if (req.url === '/mint') {
      minting.resolve();
      await releaseMint.promise;
    } else if (req.url.startsWith('/revoke/')) revoked.resolve(req.url.slice('/revoke/'.length));
    res.end(JSON.stringify({ ticket: 'ticket' }));
  });
  const wss = new WebSocketServer({ server });
  wss.on('connection', socket => {
    socket.on('message', raw => frames.push(String(raw)));
    socket.on('close', socketClosed.resolve);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const savedPath = process.env.PATH;
  t.after(async () => {
    t.mock.timers.reset();
    releaseMint.resolve();
    process.env.PATH = savedPath;
    for (const c of wss.clients) c.terminate();
    wss.close();
    await new Promise(resolve => server.close(resolve));
    await rm(root, { recursive: true, force: true });
  });
  await writeFile(join(root, 'userdata/server-runtime.json'), JSON.stringify({ origin }));
  await writeFile(join(bin, 'gh'), `#!/bin/sh\necho '{"state":"OPEN","statusCheckRollup":[]}'\n`, { mode: 0o755 });
  const session = JSON.stringify({ sessionId: 's1', token: 'tok', scopes: ['orchestration:read', 'orchestration:operate'] });
  await writeFile(join(bin, 't3'), `#!${process.execPath}
const [, , , , verb, id] = process.argv;
if (verb === 'revoke') fetch('${origin}/revoke/' + id).then(r => r.text());
else fetch('${origin}/mint').then(r => r.text()).then(() => console.log(${JSON.stringify(session)}));
`, { mode: 0o755 });
  process.env.PATH = `${bin}:${savedPath}`;

  t.mock.timers.enable({ apis: ['setTimeout'] });
  const watching = main(['--thread', 'th', '--url', 'https://github.com/o/r/pull/1'], { baseDir: root, t3Bin: join(bin, 't3') });
  await minting.promise;
  t.mock.timers.tick(60_000);
  releaseMint.resolve();
  await assert.rejects(watching, /timed out/);
  assert.equal(await revoked.promise, 's1');
  t.mock.timers.reset();
  let bound;
  await Promise.race([socketClosed.promise, new Promise(resolve => { bound = setTimeout(resolve, 3_000); })]);
  clearTimeout(bound);
  assert.deepEqual(frames, []);
});
