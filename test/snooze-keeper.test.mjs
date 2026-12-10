import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { WebSocketServer } from 'ws';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  INDEFINITE_SNOOZE_UNTIL,
  createSnoozeKeeper,
  hasExactOperateScopes,
  selectThreadsToSnooze,
  validateLoopbackOrigin,
} from '../src/snooze-keeper.mjs';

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

test('selectThreadsToSnooze targets unsnoozed untouched agent subs and sidequests only, preserving finite reminders and user-authored replies', () => {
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
    makeThread({ id: 'sq-auto', title: '◇ Antigravity reviewer: tree search' }),
    makeThread({ id: 'sq-prefix', title: 'sidequest:probe investigate' }),
    makeThread({ id: 'sq-user-replied', title: '◇ Interactive sidequest', latestUserAuthoredMessageAt: '2026-12-10T09:55:00.000Z' }),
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
      ['sq-auto', 'sidequest'],
      ['sq-prefix', 'sidequest'],
    ],
  );
  for (const item of selected) {
    assert.equal(item.snoozedUntil, INDEFINITE_SNOOZE_UNTIL);
  }
});

test('selectThreadsToSnooze respects snoozeSidequests=false', () => {
  const selected = selectThreadsToSnooze(
    [
      makeThread({ id: 'sub-1', title: '↳ sub' }),
      makeThread({ id: 'sq-1', title: '◇ sidequest' }),
    ],
    { snoozeSidequests: false },
  );
  assert.deepEqual(selected.map(t => t.threadId), ['sub-1']);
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

test('createSnoozeKeeper dispatches thread.snooze RPC, surfaces rejection cause, handles closed socket without stalling, and rejects bad session scopes/permissions', async t => {
  const root = await mkdtemp(join(tmpdir(), 't3-snooze-'));
  const dispatched = [];
  let wsConnections = 0;
  let shellThreads = [
    makeThread({ id: 'mcp:launch:sub-1', title: '↳ supertest@orchestra: Worker pool' }),
    makeThread({ id: 'mcp:launch:sq-1', title: '◇ Drop -next' }),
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
      if (match) match.snoozedUntil = req.payload.snoozedUntil;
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

  const keeper = createSnoozeKeeper({ baseDir: root, sessionFile, logFile, timeoutMs: 2000 });

  // First tick snoozes the 2 matching threads and writes 2 JSONL audit lines.
  const r1 = await keeper.reconcileOnce({ nowMs: NOW });
  assert.equal(r1.checked, 3);
  assert.deepEqual(r1.snoozed.map(s => s.threadId), ['mcp:launch:sub-1', 'mcp:launch:sq-1']);
  assert.equal(r1.errors.length, 0);
  assert.equal(wsConnections, 1);
  assert.equal(dispatched[0].tag, 'orchestration.dispatchCommand');
  assert.equal(dispatched[0].payload.type, 'thread.snooze');
  assert.equal(dispatched[0].payload.snoozedUntil, INDEFINITE_SNOOZE_UNTIL);

  const lines = (await readFile(logFile, 'utf8')).trim().split('\n').map(l => JSON.parse(l));
  assert.equal(lines.length, 2);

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

  // Over-permissive session file permissions are rejected.
  await chmod(sessionFile, 0o644);
  await assert.rejects(() => keeper.reconcileOnce({ nowMs: NOW + 20_000 }), /0600/);
  await chmod(sessionFile, 0o600);

  // Over-privileged scopes from server are rejected.
  serverScopes = ['orchestration:read', 'orchestration:operate', 'terminal:operate'];
  const freshKeeper = createSnoozeKeeper({ baseDir: root, sessionFile, logFile });
  await assert.rejects(() => freshKeeper.reconcileOnce({ nowMs: NOW + 25_000 }), /orchestration:operate/);
});
