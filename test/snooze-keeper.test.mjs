import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { WebSocketServer } from 'ws';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  INDEFINITE_SNOOZE_UNTIL,
  coordKeyId,
  coordOwnedKeys,
  createSnoozeKeeper,
  parseCoordStatusKeys,
  selectThreadsToRename,
  selectThreadsToSnooze,
  startSnoozeKeeper,
} from '../src/snooze-keeper.mjs';
import { hasExactOperateScopes, validateLoopbackOrigin } from '../src/t3-rpc.mjs';

const NOW = Date.parse('2026-12-10T10:00:00.000Z');

function makeThread(overrides = {}) {
  return {
    id: 'mcp:launch:sub-1',
    title: '↳ supertest: Declare every task',
    createdBy: 'agent',
    creationSource: 'mcp',
    settledAt: null,
    settledOverride: null,
    archivedAt: null,
    deletedAt: null,
    pinnedAt: null,
    pendingRuntimeRequest: null,
    snoozedUntil: null,
    lineage: null,
    latestUserAuthoredMessageAt: null,
    ...overrides,
  };
}

async function waitFor(predicate, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise(r => setTimeout(r, 15));
  }
  throw new Error('Timed out waiting for condition');
}

test('selectThreadsToSnooze targets unsnoozed untouched agent sub-coordinators only and leaves sidequests, finite reminders, and user-replied threads alone', () => {
  const threads = [
    makeThread({ id: 'sub-glyph', title: '↳ supertest: Worker' }),
    makeThread({ id: 'sub-prefix', title: 'sub:init/repo build slice' }),
    // Expired finite reminder / usage-limit snooze must NOT be overwritten to year 9999.
    makeThread({ id: 'sub-expired-reminder', title: '↳ reminder', snoozedUntil: '2026-12-10T09:00:00.000Z' }),
    makeThread({ id: 'sub-already-snoozed', title: '↳ snoozed', snoozedUntil: INDEFINITE_SNOOZE_UNTIL }),
    makeThread({ id: 'sub-user-replied', title: '↳ user chatted here', latestUserAuthoredMessageAt: '2026-12-10T09:50:00.000Z' }),
    makeThread({ id: 'sub-settled', title: '↳ done', settledAt: '2026-12-10T09:30:00.000Z' }),
    makeThread({ id: 'sub-archived', title: '↳ archived', archivedAt: '2026-12-10T09:30:00.000Z' }),
    makeThread({ id: 'sub-pinned', title: '↳ pinned', pinnedAt: '2026-12-10T09:30:00.000Z' }),
    makeThread({ id: 'sub-approval', title: '↳ needs approval', pendingRuntimeRequest: { id: 'req-1' } }),
    makeThread({ id: 'sub-user-created', title: '↳ manual', createdBy: 'user' }),
    // Side quests stay Active (never auto-snoozed).
    makeThread({ id: 'sq-auto', title: '◇ Antigravity reviewer: Linux' }),
    makeThread({ id: 'sq-prefix', title: 'sidequest:probe investigate' }),
    makeThread({ id: 'main-coord', title: '◆ Build servers: one governor' }),
    makeThread({ id: 'incident-coord', title: '⚠ Outage' }),
    makeThread({ id: 'thread:delegated-task:abc', title: '↳ nested delegate' }),
    makeThread({ id: 'child-lineage', title: '↳ lineage child', lineage: { parentThreadId: 'parent-1' } }),
  ];

  const selected = selectThreadsToSnooze(threads);
  assert.deepEqual(
    selected.map(t => [t.threadId, t.kind]),
    [
      ['sub-glyph', 'sub'],
      ['sub-prefix', 'sub'],
    ],
  );
  for (const item of selected) {
    assert.equal(item.snoozedUntil, INDEFINITE_SNOOZE_UNTIL);
  }
});

test('selectThreadsToRename turns raw coord launch keys into role-glyph titles and leaves everything else alone', () => {
  const L = id => `mcp:launch:${id}`;
  const threads = [
    makeThread({ id: L('sub'), title: 'sub:dev-nodes/container-spike Prove per-dev T3 containers' }),
    makeThread({ id: L('pool'), title: 'sub:init/supertest@orchestra worker pool', snoozedUntil: INDEFINITE_SNOOZE_UNTIL }),
    makeThread({ id: L('sub-bare'), title: 'sub:init/verity' }),
    makeThread({ id: L('sq'), title: 'Sidequest:flaky-ci look into it', latestUserAuthoredMessageAt: '2026-12-10T09:50:00.000Z' }),
    makeThread({ id: L('inc'), title: 'incident:db-down Postgres\nis down' }),
    makeThread({ id: L('nel'), title: 'incident:db-down\u0085Postgres' }),
    makeThread({ id: L('main'), title: 'main:wf-fixes Fix workflows' }),
    makeThread({ id: L('main-bare'), title: 'main:wf-fixes' }),
    // Already named, plain, not a key, or a key coord rejects.
    makeThread({ id: L('glyph'), title: '↳ verity: Worker' }),
    makeThread({ id: L('plain'), title: 'Review PR' }),
    makeThread({ id: L('spaced'), title: 'Incident: Fix the build' }),
    makeThread({ id: L('no-key'), title: 'sidequest: ' }),
    makeThread({ id: L('no-init'), title: 'sub:/repo Work' }),
    makeThread({ id: L('two-slashes'), title: 'sub:init/repo/part Work' }),
    makeThread({ id: L('no-slash'), title: 'sub:repo Work' }),
    makeThread({ id: L('backslash'), title: 'sidequest:a\\b Work' }),
    // A zero-width no-break space is dropped from the key, as coord normalizes it.
    makeThread({ id: 'mcp:bom', title: 'incident:﻿DB Fix' }),
    // Not ours to rename: user-made, settled, archived, a child.
    makeThread({ id: L('user-made'), title: 'sub:init/x y', createdBy: 'user' }),
    makeThread({ id: L('settled'), title: 'sub:init/x y', settledAt: '2026-12-10T09:30:00.000Z' }),
    makeThread({ id: L('archived'), title: 'sub:init/x y', archivedAt: '2026-12-10T09:30:00.000Z' }),
    makeThread({ id: L('child'), title: 'sub:init/x y', lineage: { parentThreadId: 'parent-1' } }),
  ];

  assert.deepEqual(
    selectThreadsToRename(threads).map(t => [t.threadId, t.coordKey, t.title]),
    [
      [L('sub'), 'sub:dev-nodes/container-spike', '↳ container-spike: Prove per-dev T3 containers'],
      [L('pool'), 'sub:init/supertest@orchestra', '↳ supertest@orchestra: worker pool'],
      [L('sub-bare'), 'sub:init/verity', '↳ verity'],
      [L('sq'), 'sidequest:flaky-ci', '◇ look into it'],
      [L('inc'), 'incident:db-down', '⚠ Postgres is down'],
      [L('nel'), 'incident:db-down', '⚠ Postgres'],
      [L('main'), 'main:wf-fixes', '◆ Fix workflows'],
      [L('main-bare'), 'main:wf-fixes', '◆ wf-fixes'],
      ['mcp:bom', 'incident:db', '⚠ Fix'],
    ],
  );
  // A renamed thread is never selected again.
  const renamed = selectThreadsToRename(threads).map(t => makeThread({ id: t.threadId, title: t.title }));
  assert.deepEqual(selectThreadsToRename(renamed), []);
});

test('parseCoordStatusKeys reads the keys a thread owns from coord status output', () => {
  const out = [
    'thread: mcp:launch:abc',
    'delegated child: no',
    'keys:',
    '  sidequest:workflow-fixes-1214 coord-ini-84519d3b4f186b96 sidequest: workflow-fixes-1214 — Fix things',
    '  sub:init/verity coord-ini-7efa4bbcf62ae75f sub: init/verity',
    'bypass: off',
    'hooks: on',
  ].join('\n');
  assert.deepEqual([...parseCoordStatusKeys(out)], ['sidequest:workflow-fixes-1214', 'sub:init/verity']);
  assert.deepEqual([...parseCoordStatusKeys('thread: x\nkeys: none\nbypass: off\n')], []);
  // A key registered with a space is read whole, so it can't vouch for a title naming its first word.
  const spaced = 'thread: x\nkeys:\n  main:build tools coord-ini-b833797bef9b61f5 main: build tools\nbypass: off\n';
  assert.deepEqual([...parseCoordStatusKeys(spaced)], ['main:build tools']);
  // A key that embeds a shorter key's bead id reads two ways, so it vouches for neither.
  const tricky = 'main:build coord-ini-43e5c4790fb9fc4e follow-up';
  const ambiguous = `thread: x\nkeys:\n  ${tricky} ${coordKeyId(tricky)} main: x\nbypass: off\n`;
  assert.deepEqual([...parseCoordStatusKeys(ambiguous)], []);
  // A registry error is a failed lookup, never "owns nothing".
  assert.throws(() => parseCoordStatusKeys('thread: x\nkeys: dolt: connection refused\n'), /connection refused/);
  assert.throws(() => parseCoordStatusKeys('registry: T3CODE_THREAD_ID is not set\n'), /T3CODE_THREAD_ID/);
});

test('coordOwnedKeys runs coord status as the thread and fails on errors and hangs', async t => {
  const dir = await mkdtemp(join(tmpdir(), 't3-coord-stub-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const stub = join(dir, 'coord');
  await writeFile(
    stub,
    [
      '#!/bin/sh',
      'case "$T3CODE_THREAD_ID" in',
      '  owner) printf "thread: owner\\nkeys:\\n  sub:init/verity coord-ini-7efa4bbcf62ae75f sub: init/verity\\nbypass: off\\n" ;;',
      '  down) printf "thread: down\\nkeys: dolt unavailable\\n" ;;',
      "  hang) trap '' TERM; sleep 30 ;;",
      '  *) printf "thread: x\\nkeys: none\\n" ;;',
      'esac',
    ].join('\n'),
    { mode: 0o755 },
  );
  assert.deepEqual([...(await coordOwnedKeys('owner', { coordBin: stub }))], ['sub:init/verity']);
  assert.deepEqual([...(await coordOwnedKeys('someone', { coordBin: stub }))], []);
  await assert.rejects(() => coordOwnedKeys('down', { coordBin: stub }), /dolt unavailable/);
  const t0 = Date.now();
  await assert.rejects(() => coordOwnedKeys('hang', { coordBin: stub, timeoutMs: 200 }));
  assert.ok(Date.now() - t0 < 5000, 'a lookup that ignores SIGTERM is still killed at the timeout');
});

test('validateLoopbackOrigin rejects non-loopback hosts and hasExactOperateScopes enforces least privilege', () => {
  assert.equal(validateLoopbackOrigin('http://127.0.0.1:3773').hostname, '127.0.0.1');
  assert.equal(validateLoopbackOrigin('http://localhost:3773').hostname, 'localhost');
  assert.equal(validateLoopbackOrigin('http://[::1]:3773').hostname, '[::1]');
  assert.throws(() => validateLoopbackOrigin('https://server.example.ts.net:9443'), /loopback/i);
  assert.throws(() => validateLoopbackOrigin('http://0.0.0.0:3773'), /loopback/i);
  assert.throws(() => validateLoopbackOrigin('ws://127.0.0.1:3773'), /http: or https:/i);

  assert.equal(hasExactOperateScopes(['orchestration:read', 'orchestration:operate']), true);
  assert.equal(hasExactOperateScopes(['orchestration:read']), false);
  assert.equal(
    hasExactOperateScopes(['orchestration:read', 'orchestration:operate', 'settings:write']),
    false,
  );
});

test('createSnoozeKeeper.reconcileOnce dispatches thread.snooze for subs only, surfaces errors, handles closed socket, and enforces session security', async t => {
  const root = await mkdtemp(join(tmpdir(), 't3-snooze-'));
  const dispatched = [];
  let wsConnections = 0;
  let shellThreads = [
    makeThread({ id: 'mcp:launch:sub-1', title: '↳ supertest@orchestra: Worker pool' }),
    makeThread({ id: 'mcp:launch:sq-1', title: '◇ Antigravity reviewer: Linux' }),
    makeThread({ id: 'main-1', title: '◆ Build servers' }),
  ];
  let serverScopes = ['orchestration:read', 'orchestration:operate'];
  let closeAfterFirst = false;
  let rejectCause = null;

  const server = createServer((req, res) => {
    if (req.headers.authorization !== 'Bearer snooze-token') {
      res.writeHead(401);
      res.end();
      return;
    }
    res.setHeader('content-type', 'application/json');
    if (req.url === '/api/auth/session') {
      res.end(JSON.stringify({ authenticated: true, scopes: serverScopes }));
    } else if (req.url === '/api/auth/websocket-ticket/rpc') {
      res.end(JSON.stringify({ ticket: 'snooze-ticket' }));
    } else if (req.url.startsWith('/api/orchestration/shell')) {
      res.end(JSON.stringify({ threads: shellThreads }));
    } else if (req.url.startsWith('/api/orchestration/threads/')) {
      const id = decodeURIComponent(req.url.split('/')[4]);
      const thread = shellThreads.find(th => th.id === id);
      res.end(JSON.stringify({ projection: { thread } }));
    } else {
      res.writeHead(404);
      res.end('{}');
    }
  });

  const wss = new WebSocketServer({ noServer: true });
  server.on('upgrade', (req, socket, head) => {
    if (!req.url.includes('wsTicket=snooze-ticket') || !req.url.includes('orchestrationProtocol=2')) {
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, s => wss.emit('connection', s));
  });
  wss.on('connection', socket => {
    wsConnections += 1;
    socket.on('message', data => {
      const req = JSON.parse(String(data));
      dispatched.push(req);
      if (rejectCause) {
        socket.send(
          JSON.stringify({ _tag: 'Exit', requestId: req.id, exit: { _tag: 'Failure', cause: rejectCause } }),
        );
        return;
      }
      const match = shellThreads.find(th => th.id === req.payload?.threadId);
      if (match && req.payload.type === 'thread.snooze') {
        match.snoozedUntil = req.payload.snoozedUntil;
        match.updatedAt = new Date(NOW + 1).toISOString();
      }
      if (match && req.payload.type === 'thread.metadata.update') match.title = req.payload.title;
      socket.send(
        JSON.stringify({ _tag: 'Exit', requestId: req.id, exit: { _tag: 'Success', value: { sequence: 42 } } }),
      );
      if (closeAfterFirst) socket.close();
    });
  });

  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  await mkdir(join(root, 'userdata'));
  await writeFile(join(root, 'userdata/server-runtime.json'), JSON.stringify({ origin }));
  const sessionFile = join(root, 'snooze-session.json');
  const logFile = join(root, 'snooze-keeper.jsonl');
  await writeFile(
    sessionFile,
    JSON.stringify({
      token: 'snooze-token',
      scopes: ['orchestration:read', 'orchestration:operate'],
      expiresAt: new Date(Date.now() + 300_000).toISOString(),
    }),
    { mode: 0o600 },
  );

  t.after(async () => {
    for (const c of wss.clients) c.terminate();
    wss.close();
    await new Promise(resolve => server.close(resolve));
    await rm(root, { recursive: true, force: true });
  });

  // coord's registry, as `coord status` would report it per thread.
  const owned = new Map([['mcp:launch:raw', new Set(['sub:dev-nodes/spike'])]]);
  const lookups = new Set();
  const ownedKeys = async id => {
    lookups.add(id);
    return owned.get(id) ?? new Set();
  };
  const logs = [];
  const keeper = createSnoozeKeeper({
    baseDir: root, sessionFile, logFile, timeoutMs: 2000, ownedKeys,
    logger: { error: msg => logs.push(msg) },
  });

  // First tick snoozes only the sub-coordinator (never the ◇ side quest) and writes 1 audit line.
  const r1 = await keeper.reconcileOnce({ nowMs: NOW });
  assert.equal(r1.checked, 3);
  assert.deepEqual(r1.snoozed.map(s => s.threadId), ['mcp:launch:sub-1']);
  assert.equal(r1.errors.length, 0);
  assert.equal(wsConnections, 1);
  assert.equal(dispatched[0].tag, 'orchestration.dispatchCommand');
  assert.equal(dispatched[0].payload.type, 'thread.snooze');
  assert.equal(dispatched[0].payload.snoozedUntil, INDEFINITE_SNOOZE_UNTIL);

  const lines = (await readFile(logFile, 'utf8')).trim().split('\n').map(l => JSON.parse(l));
  assert.equal(lines.length, 1);

  // Second tick sees everything already snoozed and opens zero WebSockets.
  const r2 = await keeper.reconcileOnce({ nowMs: NOW + 5000 });
  assert.equal(r2.snoozed.length, 0);
  assert.equal(wsConnections, 1);

  // Rejection cause is surfaced in errors (not swallowed).
  shellThreads = [makeThread({ id: 'mcp:launch:queued-1', title: '↳ queued sub' })];
  rejectCause = 'cannot snooze thread with queued run';
  const r3 = await keeper.reconcileOnce({ nowMs: NOW + 10_000 });
  assert.equal(r3.errors.length, 1);
  assert.match(r3.errors[0].error, /queued run/);
  rejectCause = null;

  // Closed socket after first target fails remaining targets immediately without stalling.
  shellThreads = [
    makeThread({ id: 'mcp:launch:a', title: '↳ a' }),
    makeThread({ id: 'mcp:launch:b', title: '↳ b' }),
  ];
  closeAfterFirst = true;
  const t0 = Date.now();
  const r4 = await keeper.reconcileOnce({ nowMs: NOW + 15_000 });
  assert.ok(Date.now() - t0 < 1000, 'must not wait for RPC timeout on closed socket');
  assert.equal(r4.snoozed.length, 1);
  assert.equal(r4.errors.length, 1);
  closeAfterFirst = false;

  // A sub launched with its raw coord key is renamed to its ↳ title and snoozed in the same tick; a
  // key-like title coord never claimed for that thread (a scheduled task, another launcher) is left alone.
  shellThreads = [
    makeThread({ id: 'mcp:launch:raw', title: 'sub:dev-nodes/spike Prove it' }),
    makeThread({ id: 'mcp:launch:scheduled', title: 'incident:db Check replication' }),
  ];
  dispatched.length = 0;
  const r5 = await keeper.reconcileOnce({ nowMs: NOW + 17_000 });
  assert.deepEqual(r5.errors, []);
  assert.deepEqual(r5.renamed.map(r => [r.threadId, r.title]), [['mcp:launch:raw', '↳ spike: Prove it']]);
  assert.equal(shellThreads[1].title, 'incident:db Check replication');
  assert.deepEqual(r5.snoozed.map(s => s.threadId), ['mcp:launch:raw']);
  assert.equal(shellThreads[0].title, '↳ spike: Prove it');
  assert.equal(shellThreads[0].snoozedUntil, INDEFINITE_SNOOZE_UNTIL);
  const r6 = await keeper.reconcileOnce({ nowMs: NOW + 18_000 });
  assert.deepEqual([r6.renamed.length, r6.snoozed.length], [0, 0]);

  await t.test('skips renaming a thread settled during the coord lookup', async () => {
    const thread = makeThread({ id: 'mcp:launch:settled', title: 'sidequest:settled check the queue' });
    const lookup = Promise.withResolvers();
    shellThreads = [thread];
    dispatched.length = 0;
    owned.set(thread.id, lookup.promise);

    const reconciliation = keeper.reconcileOnce({ nowMs: NOW + 19_000 });
    await waitFor(() => lookups.has(thread.id));
    thread.settledAt = new Date(NOW).toISOString();
    lookup.resolve(new Set(['sidequest:settled']));

    const result = await reconciliation;
    assert.deepEqual(result.errors, []);
    assert.deepEqual(dispatched.filter(req => req.payload.type === 'thread.metadata.update'), []);
  });

  await t.test('skips a one-shot rename after a title round trip during the coord lookup', async () => {
    const key = 'sub:review/round-trip';
    const rawTitle = `${key} check the queue`;
    const thread = makeThread({
      id: 'mcp:launch:round-trip', title: rawTitle, updatedAt: new Date(NOW).toISOString(),
    });
    const stale = Promise.withResolvers();
    shellThreads = [thread];
    dispatched.length = 0;
    owned.set(thread.id, stale.promise);

    const reconciliation = keeper.reconcileOnce({ nowMs: NOW + 19_500 });
    await waitFor(() => lookups.has(thread.id));
    thread.title = 'Check the queue';
    thread.updatedAt = new Date(NOW + 2).toISOString();
    owned.delete(thread.id);
    thread.title = rawTitle;
    thread.updatedAt = new Date(NOW + 3).toISOString();
    stale.resolve(new Set([key]));

    const result = await reconciliation;
    assert.deepEqual(result.errors, []);
    assert.deepEqual(dispatched.map(req => req.payload.type), ['thread.snooze']);
    assert.equal(thread.title, rawTitle);
    assert.ok(logs.some(msg => msg.includes(thread.id) && /revision changed/i.test(msg)));
  });

  // Over-permissive session file permissions are rejected.
  await chmod(sessionFile, 0o644);
  await assert.rejects(() => keeper.reconcileOnce({ nowMs: NOW + 20_000 }), /0600/);
  await chmod(sessionFile, 0o600);

  // Over-privileged scopes from server are rejected.
  serverScopes = ['orchestration:read', 'orchestration:operate', 'terminal:operate'];
  const freshKeeper = createSnoozeKeeper({ baseDir: root, sessionFile, logFile });
  await assert.rejects(() => freshKeeper.reconcileOnce({ nowMs: NOW + 25_000 }), /orchestration:operate/);
});

test('startSnoozeKeeper streams subscribeShell events, re-snoozes on live thread.updated without polling, handles reconnect and heartbeat', async t => {
  const root = await mkdtemp(join(tmpdir(), 't3-snooze-stream-'));
  let httpShellCalls = 0;
  let wsConnections = 0;
  let activeServerSocket = null;
  let subRequestId = null;
  let ackCount = 0;
  let pingCount = 0;
  let respondToPing = true;
  let interruptReceived = false;
  const snoozeCommands = [];
  const renameCommands = [];
  let rejectNextRename = false;
  let renameReads = 0;
  let afterRenameRead;
  let holdRenameReads;

  let snapshotThreads = [
    makeThread({ id: 'mcp:launch:sub-initial', title: '↳ repo: Initial sub' }),
    makeThread({ id: 'mcp:launch:sq-keep', title: '◇ Side quest stays active' }),
  ];

  const server = createServer((req, res) => {
    res.setHeader('content-type', 'application/json');
    if (req.url === '/api/auth/session') {
      res.end(JSON.stringify({ authenticated: true, scopes: ['orchestration:read', 'orchestration:operate'] }));
    } else if (req.url === '/api/auth/websocket-ticket/rpc') {
      res.end(JSON.stringify({ ticket: 'stream-ticket' }));
    } else if (req.url.startsWith('/api/orchestration/shell')) {
      httpShellCalls += 1;
      respondToRenameRead(res, { threads: snapshotThreads });
    } else if (req.url.startsWith('/api/orchestration/threads/')) {
      const id = decodeURIComponent(req.url.split('/')[4]);
      const thread = snapshotThreads.find(th => th.id === id);
      if (!thread) res.statusCode = 404;
      respondToRenameRead(res, { projection: { thread } });
    } else {
      res.writeHead(404);
      res.end('{}');
    }
  });
  function respondToRenameRead(res, body) {
    const payload = JSON.stringify(body);
    renameReads += 1;
    afterRenameRead?.();
    if (holdRenameReads) void holdRenameReads.then(() => res.end(payload));
    else res.end(payload);
  }

  const wss = new WebSocketServer({ noServer: true });
  server.on('upgrade', (req, socket, head) => {
    wss.handleUpgrade(req, socket, head, s => wss.emit('connection', s));
  });

  wss.on('connection', socket => {
    wsConnections += 1;
    activeServerSocket = socket;
    socket.on('message', raw => {
      for (const line of String(raw).trim().split('\n')) {
        if (!line) continue;
        const frame = JSON.parse(line);
        if (frame._tag === 'Ping') {
          pingCount += 1;
          if (respondToPing) socket.send(JSON.stringify({ _tag: 'Pong' }) + '\n');
          continue;
        }
        if (frame._tag === 'Ack') {
          ackCount += 1;
          continue;
        }
        if (frame._tag === 'Interrupt') {
          interruptReceived = true;
          continue;
        }
        if (frame._tag === 'Request' && frame.tag === 'orchestration.subscribeShell') {
          subRequestId = frame.id;
          socket.send(
            JSON.stringify({
              _tag: 'Chunk',
              requestId: frame.id,
              values: [
                {
                  kind: 'snapshot',
                  snapshot: { snapshotSequence: 100, projects: [], threads: snapshotThreads, archivedThreads: [] },
                },
              ],
            }) + '\n',
          );
          continue;
        }
        if (frame._tag === 'Request' && frame.tag === 'orchestration.dispatchCommand') {
          const match = snapshotThreads.find(th => th.id === frame.payload.threadId);
          if (frame.payload.type === 'thread.metadata.update' && rejectNextRename) {
            rejectNextRename = false;
            socket.send(
              JSON.stringify({ _tag: 'Exit', requestId: frame.id, exit: { _tag: 'Failure', cause: 'busy' } }) + '\n',
            );
            continue;
          }
          if (frame.payload.type === 'thread.metadata.update') {
            renameCommands.push(frame.payload);
            if (match) match.title = frame.payload.title;
          } else {
            snoozeCommands.push(frame.payload);
            if (match) match.snoozedUntil = frame.payload.snoozedUntil;
          }
          socket.send(
            JSON.stringify({
              _tag: 'Exit',
              requestId: frame.id,
              exit: { _tag: 'Success', value: { sequence: 101 } },
            }) + '\n',
          );
          // Echo the snoozed thread update back on the stream, just like T3's ShellStream.
          if (subRequestId && match) {
            socket.send(
              JSON.stringify({
                _tag: 'Chunk',
                requestId: subRequestId,
                values: [{ kind: 'thread.updated', sequence: 101, location: 'active', thread: { ...match } }],
              }) + '\n',
            );
          }
        }
      }
    });
  });

  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  await mkdir(join(root, 'userdata'));
  await writeFile(join(root, 'userdata/server-runtime.json'), JSON.stringify({ origin }));
  const sessionFile = join(root, 'snooze-session.json');
  const logFile = join(root, 'snooze-keeper.jsonl');
  await writeFile(
    sessionFile,
    JSON.stringify({
      token: 'snooze-token',
      scopes: ['orchestration:read', 'orchestration:operate'],
      expiresAt: new Date(Date.now() + 60 * 60_000).toISOString(),
    }),
    { mode: 0o600 },
  );

  const logs = [];
  const lookups = new Map();
  const pendingLookups = new Map();
  const provenanceRetries = 4;
  // coord's registry: thread id -> keys it owns. Raw-key threads in this test own their key unless noted.
  const claimed = new Map([
    ['mcp:launch:sq-raw', 'sidequest:probe'],
    ['mcp:launch:sq-idle', 'sidequest:idle'],
    ['mcp:launch:sq-drop', 'sidequest:drop'],
    ['mcp:launch:sub-after-drop', 'sub:init/repo2'],
  ]);
  const handle = startSnoozeKeeper({
    baseDir: root,
    sessionFile,
    logFile,
    heartbeatMs: 100,
    reconnectBaseMs: 40,
    reconnectMaxMs: 120,
    echoWindowMs: 150,
    errorBackoffMs: 500,
    provenanceRetries,
    provenanceRetryMs: 40,
    ownedKeys: async id => {
      lookups.set(id, (lookups.get(id) ?? 0) + 1);
      return pendingLookups.get(id) ?? new Set(claimed.has(id) ? [claimed.get(id)] : []);
    },
    timeoutMs: 2000,
    logger: { error: msg => logs.push(msg) },
  });

  t.after(async () => {
    await handle.stop();
    for (const c of wss.clients) c.terminate();
    wss.close();
    await new Promise(resolve => server.close(resolve));
    await rm(root, { recursive: true, force: true });
  });

  // 1. Initial snapshot snoozes only sub-initial, never sq-keep, with zero HTTP shell polling.
  await waitFor(() => snoozeCommands.length === 1 && ackCount >= 2);
  assert.equal(httpShellCalls, 0);
  assert.equal(snoozeCommands[0].threadId, 'mcp:launch:sub-initial');

  // 2. Simulate t3_thread_send clearing snoozedUntil to null on the live stream -> immediate re-snooze on same WS!
  snapshotThreads[0].snoozedUntil = null;
  activeServerSocket.send(
    JSON.stringify({
      _tag: 'Chunk',
      requestId: subRequestId,
      values: [
        {
          kind: 'thread.updated',
          sequence: 105,
          location: 'active',
          thread: { ...snapshotThreads[0] },
        },
      ],
    }) + '\n',
  );
  await waitFor(() => snoozeCommands.length === 2);
  assert.equal(wsConnections, 1);
  assert.equal(snoozeCommands[1].threadId, 'mcp:launch:sub-initial');

  // 2b. A raw sidequest arriving live is renamed once and never snoozed, even when a stale update still
  // carrying the raw title is delivered after the rename's echo.
  const rawSq = makeThread({ id: 'mcp:launch:sq-raw', title: 'sidequest:probe look into it' });
  snapshotThreads.push(rawSq);
  const sendStreamItem = item =>
    activeServerSocket.send(
      JSON.stringify({
        _tag: 'Chunk',
        requestId: subRequestId,
        values: [item],
      }) + '\n',
    );
  const sendUpdate = (thread, location = 'active') =>
    sendStreamItem({ kind: 'thread.updated', sequence: 106, location, thread });
  sendUpdate({ ...rawSq });
  await waitFor(() => renameCommands.length === 1 && rawSq.title === '◇ look into it');
  sendUpdate({ ...rawSq, title: 'sidequest:probe look into it' });
  await new Promise(r => setTimeout(r, 200));
  assert.deepEqual(renameCommands.map(c => [c.threadId, c.title]), [['mcp:launch:sq-raw', '◇ look into it']]);
  assert.ok(!snoozeCommands.some(c => c.threadId === 'mcp:launch:sq-raw'));
  renameCommands.length = 0;

  // 2c. A rejected rename of an idle thread (no further updates) is retried after the backoff.
  const idleSq = makeThread({ id: 'mcp:launch:sq-idle', title: 'sidequest:idle quiet one' });
  snapshotThreads.push(idleSq);
  rejectNextRename = true;
  sendUpdate({ ...idleSq });
  await waitFor(() => idleSq.title === '◇ quiet one', 2500);
  assert.deepEqual(renameCommands.map(c => c.threadId), ['mcp:launch:sq-idle']);
  renameCommands.length = 0;

  // 2d. A raw-key title is renamed only once coord shows the thread owning that key: a claim that lands
  // after the thread appears is picked up, and a thread coord never claims keeps its title.
  const lateSq = makeThread({ id: 'mcp:launch:sq-late', title: 'sidequest:late arrives later' });
  const neverSq = makeThread({ id: 'mcp:launch:sq-never', title: 'sidequest:never not coord' });
  snapshotThreads.push(lateSq, neverSq);
  // Repeated updates while a claim is pending don't spend the recheck budget.
  for (let i = 0; i < 6; i += 1) sendUpdate({ ...lateSq });
  sendUpdate({ ...neverSq });
  await new Promise(r => setTimeout(r, 60));
  assert.deepEqual(renameCommands, []);
  claimed.set('mcp:launch:sq-late', 'sidequest:late');
  await waitFor(() => lateSq.title === '◇ arrives later', 2500);
  await new Promise(r => setTimeout(r, 700));
  assert.deepEqual(renameCommands.map(c => c.threadId), ['mcp:launch:sq-late']);
  assert.equal(neverSq.title, 'sidequest:never not coord');
  renameCommands.length = 0;

  await t.test('skips renaming a thread archived during the coord lookup', async () => {
    const thread = makeThread({ id: 'mcp:launch:sq-archived', title: 'sidequest:archived check the queue' });
    const lookup = Promise.withResolvers();
    pendingLookups.set(thread.id, lookup.promise);
    sendUpdate(thread);
    await waitFor(() => lookups.has(thread.id));

    const archived = { ...thread, archivedAt: new Date(NOW).toISOString() };
    const beforeArchive = ackCount;
    sendUpdate(archived, 'archived');
    await waitFor(() => ackCount > beforeArchive);
    lookup.resolve(new Set(['sidequest:archived']));

    // The next acknowledgment arrives after the lookup continuation has had a chance to dispatch.
    const afterArchive = ackCount;
    sendUpdate(archived, 'archived');
    await waitFor(() => ackCount > afterArchive);
    assert.deepEqual(renameCommands.filter(c => c.threadId === thread.id), []);
  });
  renameCommands.length = 0;

  await t.test('skips a rename when the authoritative shell has archived the thread before the stream reports it', async () => {
    const thread = makeThread({ id: 'mcp:launch:sq-buffered', title: 'sidequest:buffered check the queue' });
    const lookup = Promise.withResolvers();
    snapshotThreads.push(thread);
    pendingLookups.set(thread.id, lookup.promise);
    sendUpdate(thread);
    await waitFor(() => lookups.has(thread.id));

    snapshotThreads = snapshotThreads.filter(th => th.id !== thread.id);
    const beforeRead = renameReads;
    lookup.resolve(new Set(['sidequest:buffered']));
    const renamed = () => renameCommands.some(c => c.threadId === thread.id);
    await waitFor(() => renameReads > beforeRead || renamed());
    const beforePing = pingCount;
    await waitFor(() => pingCount > beforePing);
    assert.equal(renamed(), false);
    sendStreamItem({ kind: 'thread.removed', sequence: 107, threadId: thread.id });
  });
  renameCommands.length = 0;

  await t.test('checks ownership again when a raw title changes away and back during a lookup', async () => {
    const rawTitle = 'sidequest:returned check the queue';
    const thread = makeThread({ id: 'mcp:launch:sq-returned', title: rawTitle });
    const stale = Promise.withResolvers();
    const current = Promise.withResolvers();
    snapshotThreads.push(thread);
    pendingLookups.set(thread.id, stale.promise);
    sendUpdate(thread);
    await waitFor(() => lookups.has(thread.id));

    const beforePlainTitle = ackCount;
    thread.title = 'Check the queue';
    sendUpdate(thread);
    await waitFor(() => ackCount > beforePlainTitle);
    const beforeRawTitle = ackCount;
    thread.title = rawTitle;
    sendUpdate(thread);
    await waitFor(() => ackCount > beforeRawTitle);
    pendingLookups.set(thread.id, current.promise);
    stale.resolve(new Set(['sidequest:returned']));

    const renamed = () => renameCommands.some(c => c.threadId === thread.id);
    await waitFor(() => lookups.get(thread.id) === 2 || renamed());
    assert.equal(renamed(), false);
    assert.equal(lookups.get(thread.id), 2);
    current.resolve(new Set(['sidequest:returned']));
    await waitFor(renamed);
  });
  renameCommands.length = 0;

  for (const sendRevision of [true, false]) {
    await t.test(`rechecks ownership after a title round trip ${sendRevision ? 'coalesced by' : 'deduplicated from'} the stream`, async () => {
      const thread = makeThread({
        id: `mcp:launch:sq-round-trip-${sendRevision}`,
        title: 'sidequest:round-trip check the queue',
        updatedAt: new Date(NOW).toISOString(),
      });
      const stale = Promise.withResolvers();
      const current = Promise.withResolvers();
      snapshotThreads.push(thread);
      pendingLookups.set(thread.id, stale.promise);
      sendUpdate(thread);
      const renamed = () => renameCommands.some(c => c.threadId === thread.id);
      try {
        await waitFor(() => lookups.has(thread.id));
        thread.updatedAt = new Date(NOW + 50).toISOString();
        if (sendRevision) {
          const beforeUpdate = ackCount;
          sendUpdate(thread);
          await waitFor(() => ackCount > beforeUpdate);
        }
        pendingLookups.set(thread.id, current.promise);
        stale.resolve(new Set(['sidequest:round-trip']));
        await waitFor(() => lookups.get(thread.id) === 2 || renamed());
        assert.equal(renamed(), false);
        current.resolve(new Set(['sidequest:round-trip']));
        await waitFor(renamed);
      } finally {
        stale.resolve(new Set());
        current.resolve(new Set());
        pendingLookups.delete(thread.id);
        snapshotThreads = snapshotThreads.filter(th => th !== thread);
        sendStreamItem({ kind: 'thread.removed', sequence: 107, threadId: thread.id });
      }
    });
  }
  renameCommands.length = 0;

  await t.test('renames once output stops changing the revision during owned lookups', async () => {
    const thread = makeThread({
      id: 'mcp:launch:sq-busy', title: 'sidequest:busy check the queue', updatedAt: new Date(NOW).toISOString(),
    });
    const owned = new Set(['sidequest:busy']);
    let lookup = Promise.withResolvers();
    snapshotThreads.push(thread);
    pendingLookups.set(thread.id, lookup.promise);
    sendUpdate(thread);

    const renames = () => renameCommands.filter(c => c.threadId === thread.id);
    // Exercise more discards than the miss budget for both stream and fresh-read revision changes.
    const discardsPerSource = provenanceRetries + 1;
    try {
      for (let i = 1; i <= 2 * discardsPerSource; i += 1) {
        await waitFor(() => lookups.get(thread.id) >= i || renames().length > 0);
        assert.deepEqual(renames(), []);
        thread.updatedAt = new Date(NOW + i).toISOString();
        if (i <= discardsPerSource) {
          const beforeUpdate = ackCount;
          sendUpdate(thread);
          await waitFor(() => ackCount > beforeUpdate);
        }
        const next = Promise.withResolvers();
        pendingLookups.set(thread.id, next.promise);
        lookup.resolve(owned);
        lookup = next;
      }
      await waitFor(() => lookups.get(thread.id) > 2 * discardsPerSource || renames().length > 0);
      assert.deepEqual(renames(), []);
      lookup.resolve(owned);
      await waitFor(() => thread.title === '◇ check the queue');
      assert.deepEqual(renames().map(c => c.title), ['◇ check the queue']);
    } finally {
      lookup.resolve(new Set());
      pendingLookups.delete(thread.id);
      snapshotThreads = snapshotThreads.filter(th => th !== thread);
      sendStreamItem({ kind: 'thread.removed', sequence: 107, threadId: thread.id });
    }
  });
  renameCommands.length = 0;

  await t.test('logs and backs off a failed coord lookup when the shell revision changes', async () => {
    const thread = makeThread({
      id: 'mcp:launch:sq-status-error',
      title: 'sidequest:status-error check the queue',
      updatedAt: new Date(NOW).toISOString(),
    });
    const lookup = Promise.withResolvers();
    const error = new Error('registry unavailable during output');
    snapshotThreads.push(thread);
    pendingLookups.set(thread.id, lookup.promise);
    sendUpdate(thread);
    try {
      await waitFor(() => lookups.has(thread.id));
      const beforeRevision = ackCount;
      thread.updatedAt = new Date(NOW + 1).toISOString();
      sendUpdate(thread);
      await waitFor(() => ackCount > beforeRevision);

      claimed.set(thread.id, 'sidequest:status-error');
      pendingLookups.delete(thread.id);
      lookup.reject(error);

      const beforeNextUpdate = ackCount;
      thread.updatedAt = new Date(NOW + 2).toISOString();
      sendUpdate(thread);
      await waitFor(() => ackCount > beforeNextUpdate);
      assert.equal(logs.filter(msg => msg.includes(thread.id) && msg.includes(error.message)).length, 1);
      await new Promise(r => setTimeout(r, 100));
      assert.equal(lookups.get(thread.id), 1);
      await waitFor(() => thread.title === '◇ check the queue');
      assert.equal(lookups.get(thread.id), 2);
    } finally {
      lookup.resolve(new Set());
      pendingLookups.delete(thread.id);
      claimed.delete(thread.id);
      snapshotThreads = snapshotThreads.filter(th => th !== thread);
      sendStreamItem({ kind: 'thread.removed', sequence: 107, threadId: thread.id });
    }
  });
  renameCommands.length = 0;

  await t.test('rechecks a transient fresh title when the stream deduplicates the return to raw', async () => {
    const rawTitle = 'sidequest:transient check the queue';
    const thread = makeThread({
      id: 'mcp:launch:sq-transient',
      title: rawTitle,
      updatedAt: new Date(NOW).toISOString(),
    });
    claimed.set(thread.id, 'sidequest:transient');
    snapshotThreads.push(thread);
    sendUpdate(thread);
    thread.title = 'Check the queue';
    thread.updatedAt = new Date(NOW + 50).toISOString();
    afterRenameRead = () => {
      thread.title = rawTitle;
      thread.updatedAt = new Date(NOW + 100).toISOString();
      afterRenameRead = undefined;
    };
    try {
      await waitFor(() => thread.title === '◇ check the queue');
      assert.deepEqual(renameCommands.filter(c => c.threadId === thread.id).map(c => c.title), ['◇ check the queue']);
    } finally {
      afterRenameRead = undefined;
      snapshotThreads = snapshotThreads.filter(th => th !== thread);
      sendStreamItem({ kind: 'thread.removed', sequence: 107, threadId: thread.id });
    }
  });
  renameCommands.length = 0;

  await t.test('retries an exhausted coord lookup when the raw title returns', async () => {
    const exhaustedLookups = provenanceRetries + 1;
    await waitFor(() => lookups.get(neverSq.id) >= exhaustedLookups);
    assert.equal(lookups.get(neverSq.id), exhaustedLookups);
    const beforePlainTitle = ackCount;
    sendUpdate({ ...neverSq, title: 'Check the queue' });
    await waitFor(() => ackCount > beforePlainTitle);

    claimed.set(neverSq.id, 'sidequest:never');
    const beforeRawTitle = ackCount;
    sendUpdate({ ...neverSq });
    await waitFor(() => ackCount > beforeRawTitle);
    assert.equal(lookups.get(neverSq.id), exhaustedLookups + 1);
    await waitFor(() => renameCommands.some(c => c.threadId === neverSq.id));
    assert.deepEqual(renameCommands.filter(c => c.threadId === neverSq.id).map(c => c.title), ['◇ not coord']);
  });
  claimed.delete(neverSq.id);
  renameCommands.length = 0;

  await t.test('logs exhausted ownership once and probes again only on an update after the cooldown', async t => {
    const rawTitle = 'sidequest:registry-cache check the queue';
    const thread = makeThread({ id: 'mcp:launch:sq-registry-cache', title: rawTitle });
    const wallNow = Date.now;
    let elapsedMs = 0;
    t.mock.method(Date, 'now', () => wallNow() + elapsedMs);
    const updateRevision = async () => {
      const beforeUpdate = ackCount;
      thread.updatedAt = new Date(Date.now()).toISOString();
      sendUpdate(thread);
      await waitFor(() => ackCount > beforeUpdate);
    };
    const diagnostics = () => logs.filter(msg => msg.includes(thread.id) && msg.includes(rawTitle));
    const initialLookups = provenanceRetries + 1;
    snapshotThreads.push(thread);
    try {
      await updateRevision();
      await waitFor(() => lookups.get(thread.id) === initialLookups);
      elapsedMs = 9 * 60_000;
      await updateRevision();
      assert.equal(lookups.get(thread.id), initialLookups);

      elapsedMs += 2 * 60_000;
      await new Promise(r => setTimeout(r, 100));
      assert.equal(lookups.get(thread.id), initialLookups, 'an idle thread does not probe');
      await updateRevision();
      assert.equal(lookups.get(thread.id), initialLookups + 1);
      await updateRevision();
      await new Promise(r => setTimeout(r, 100));
      assert.equal(lookups.get(thread.id), initialLookups + 1);
      assert.equal(thread.title, rawTitle);
      assert.equal(diagnostics().length, 1);

      claimed.set(thread.id, 'sidequest:registry-cache');
      elapsedMs += 11 * 60_000;
      await updateRevision();
      await waitFor(() => thread.title === '◇ check the queue');
      assert.equal(lookups.get(thread.id), initialLookups + 2);
    } finally {
      claimed.delete(thread.id);
      snapshotThreads = snapshotThreads.filter(th => th !== thread);
      sendStreamItem({ kind: 'thread.removed', sequence: 107, threadId: thread.id });
    }
  });
  renameCommands.length = 0;

  // 3. Heartbeat Ping/Pong keeps the live connection healthy.
  await waitFor(() => pingCount >= 1);
  assert.equal(wsConnections, 1);

  // 4. Server drops connection while a new unsnoozed sub appears -> reconnects and snoozes from fresh snapshot!
  snapshotThreads.push(makeThread({ id: 'mcp:launch:sub-after-drop', title: 'sub:init/repo2 slice' }));
  activeServerSocket.close();
  await waitFor(() => wsConnections >= 2 && snoozeCommands.length === 3);
  assert.equal(snoozeCommands[2].threadId, 'mcp:launch:sub-after-drop');
  // Its raw coord key title is replaced by the ↳ title, once.
  await waitFor(() => renameCommands.length === 1);
  assert.deepEqual(
    [renameCommands[0].threadId, renameCommands[0].title],
    ['mcp:launch:sub-after-drop', '↳ repo2: slice'],
  );
  renameCommands.length = 0;

  await t.test('bounds concurrent rename lookups and reads on reconnect, using per-thread reads', async () => {
    const batch = Array.from({ length: 7 }, (_, i) =>
      makeThread({ id: `mcp:launch:sq-batch-${i}`, title: `sidequest:batch item ${i}` }));
    const ownership = Promise.withResolvers();
    const reads = Promise.withResolvers();
    holdRenameReads = reads.promise;
    for (const thread of batch) pendingLookups.set(thread.id, ownership.promise);
    snapshotThreads.push(...batch);
    const started = () => batch.filter(th => lookups.has(th.id)).length;
    const allRenamed = () => batch.every(th => th.title.startsWith('◇'));
    const beforeReads = renameReads;
    const beforeShellReads = httpShellCalls;
    activeServerSocket.close();
    try {
      await waitFor(() => started() >= 4);
      assert.equal(started(), 4);
      ownership.resolve(new Set(['sidequest:batch']));
      await waitFor(() => renameReads >= beforeReads + 4);
      assert.equal(started(), 4, 'blocked HTTP reads still occupy rename slots');
      reads.resolve();
      await waitFor(allRenamed);
      assert.equal(httpShellCalls, beforeShellReads);
    } finally {
      ownership.resolve(new Set(['sidequest:batch']));
      reads.resolve();
      holdRenameReads = undefined;
      await waitFor(allRenamed);
      snapshotThreads = snapshotThreads.filter(th => !batch.includes(th));
    }
  });
  renameCommands.length = 0;

  await t.test('suppresses stale rename echoes until a new snapshot drops the thread', async () => {
    const rawTitle = 'sidequest:snapshot check the queue';
    const thread = makeThread({ id: 'mcp:launch:sq-snapshot', title: rawTitle });
    claimed.set(thread.id, 'sidequest:snapshot');
    snapshotThreads.push(thread);
    sendUpdate(thread);
    await waitFor(() => thread.title === '◇ check the queue');
    const beforeEcho = ackCount;
    sendUpdate({ ...thread, title: rawTitle });
    await waitFor(() => ackCount > beforeEcho);
    assert.equal(lookups.get(thread.id), 1);

    snapshotThreads = snapshotThreads.filter(th => th !== thread);
    const beforeSnapshot = ackCount;
    sendStreamItem({ kind: 'snapshot', snapshot: { threads: snapshotThreads } });
    await waitFor(() => ackCount > beforeSnapshot);
    thread.title = rawTitle;
    snapshotThreads.push(thread);
    sendUpdate(thread);
    await waitFor(() => thread.title === '◇ check the queue');
    assert.equal(lookups.get(thread.id), 2);
  });
  renameCommands.length = 0;

  await t.test('keeps rename backoff across a project enrichment snapshot and reconnect', async () => {
    const dropSq = makeThread({ id: 'mcp:launch:sq-drop', title: 'sidequest:drop across reconnect' });
    snapshotThreads.push(dropSq);
    rejectNextRename = true;
    sendUpdate({ ...dropSq });
    await waitFor(() => logs.some(l => l.includes('failed to rename mcp:launch:sq-drop')));

    const beforeEnrichment = ackCount;
    sendStreamItem({
      kind: 'snapshot',
      snapshot: { snapshotSequence: 106, projects: [], threads: [], archivedThreads: [] },
      resolvedRepositoryIdentityRoots: ['/tmp/enriched-project'],
    });
    await waitFor(() => ackCount > beforeEnrichment);

    const connBeforeDrop = wsConnections;
    const beforeReconnect = ackCount;
    activeServerSocket.close();
    await waitFor(() => wsConnections > connBeforeDrop && ackCount > beforeReconnect);
    assert.equal(lookups.get(dropSq.id), 1, 'the new connection must wait out the backoff');
    await waitFor(() => dropSq.title === '◇ across reconnect', 2500);
  });

  // 5. Transport drop mid-dispatch does NOT poison threadBackoff: reconnect immediately snoozes it.
  const shellCallsBeforeSnooze = httpShellCalls;
  let dropNextDispatch = true;
  const origDispatchCount = snoozeCommands.length;
  // Re-attach handler check via a thread that triggers a disconnect before reply.
  snapshotThreads.push(makeThread({ id: 'mcp:launch:sub-mid-drop', title: '↳ mid-drop sub' }));
  const prevOnMessage = activeServerSocket.listeners('message')[0];
  activeServerSocket.removeListener('message', prevOnMessage);
  activeServerSocket.on('message', raw => {
    const first = JSON.parse(String(raw).trim().split('\n')[0]);
    if (dropNextDispatch && first._tag === 'Request' && first.tag === 'orchestration.dispatchCommand') {
      dropNextDispatch = false;
      activeServerSocket.close();
      return;
    }
    prevOnMessage(raw);
  });
  activeServerSocket.send(
    JSON.stringify({
      _tag: 'Chunk',
      requestId: subRequestId,
      values: [
        {
          kind: 'thread.updated',
          sequence: 110,
          location: 'active',
          thread: { ...snapshotThreads[snapshotThreads.length - 1] },
        },
      ],
    }) + '\n',
  );
  await waitFor(() => snoozeCommands.length === origDispatchCount + 1, 2500);
  assert.equal(snoozeCommands[snoozeCommands.length - 1].threadId, 'mcp:launch:sub-mid-drop');

  // 6. Dead/unresponsive socket (no Pong) triggers heartbeat timeout reconnect.
  const connBeforeDead = wsConnections;
  respondToPing = false;
  await waitFor(() => wsConnections > connBeforeDead, 2500);
  respondToPing = true;

  // 7. Clean stop sends Interrupt, closes socket, and logs no false failure.
  const failLogsBeforeStop = logs.filter(l => l.includes('failed to snooze')).length;
  await handle.stop();
  assert.equal(interruptReceived, true);
  assert.equal(httpShellCalls, shellCallsBeforeSnooze);
  assert.equal(logs.filter(l => l.includes('failed to snooze')).length, failLogsBeforeStop);
});
