import { realpathSync } from 'node:fs';
import { appendFile, chmod, mkdir, readFile, stat } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const INDEFINITE_SNOOZE_UNTIL = '9999-12-31T23:59:59.000Z';

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);
const REQUIRED_SCOPES = new Set(['orchestration:read', 'orchestration:operate']);
const SUB_TITLE_RE = /^(?:↳(?:\s|$)|sub:)/i;
const SIDEQUEST_TITLE_RE = /^(?:◇(?:\s|$)|sidequest:)/i;

export function validateLoopbackOrigin(rawOrigin) {
  const origin = new URL(rawOrigin);
  if (origin.protocol !== 'http:' && origin.protocol !== 'https:') {
    throw new Error('Snooze keeper origin must be http: or https:');
  }
  if (!LOOPBACK_HOSTS.has(origin.hostname)) {
    throw new Error(`Snooze keeper only connects to loopback T3 servers, got ${origin.hostname}`);
  }
  return origin;
}

export function hasExactOperateScopes(scopes) {
  if (!Array.isArray(scopes)) return false;
  const unique = new Set(scopes);
  if (unique.size !== REQUIRED_SCOPES.size) return false;
  for (const required of REQUIRED_SCOPES) {
    if (!unique.has(required)) return false;
  }
  return true;
}

function isNestedChildThread(thread) {
  if (thread?.lineage?.parentThreadId != null) return true;
  const id = typeof thread?.id === 'string' ? thread.id : '';
  return id.startsWith('thread:delegated-task:') || id.startsWith('thread:subagent:');
}

function formatExitCause(exit) {
  if (!exit || typeof exit !== 'object') return '';
  const raw = exit.cause ?? exit.error ?? exit.defect;
  if (!raw) return '';
  const text = typeof raw === 'string' ? raw : JSON.stringify(raw);
  return text ? `: ${text.slice(0, 200)}` : '';
}

export function selectThreadsToSnooze(
  threads,
  {
    snoozeSidequests = true,
    snoozedUntil = INDEFINITE_SNOOZE_UNTIL,
  } = {},
) {
  if (!Array.isArray(threads)) return [];
  const targets = [];
  for (const thread of threads) {
    if (!thread || typeof thread.id !== 'string' || !thread.id) continue;
    if (thread.deletedAt != null || thread.archivedAt != null) continue;
    if (thread.settledAt != null || thread.settledOverride === 'settled') continue;
    if (thread.pinnedAt != null) continue;
    if (thread.pendingRuntimeRequest != null) continue;
    if (isNestedChildThread(thread)) continue;
    if (thread.createdBy !== 'agent') continue;

    // Never override an explicit snooze (active OR expired finite reminder / usage-limit snooze).
    // Only act when snoozedUntil is unset (newly launched or cleared to null by t3_thread_send).
    if (thread.snoozedUntil != null) continue;

    // If Jamie has ever typed directly into this thread (sub or sidequest), leave it visible.
    if (thread.latestUserAuthoredMessageAt != null) continue;

    const title = typeof thread.title === 'string' ? thread.title.trim() : '';
    if (SUB_TITLE_RE.test(title)) {
      targets.push({
        threadId: thread.id,
        title,
        kind: 'sub',
        reason: 'sub_coordinator_auto_snooze',
        snoozedUntil,
      });
      continue;
    }

    if (snoozeSidequests && SIDEQUEST_TITLE_RE.test(title)) {
      targets.push({
        threadId: thread.id,
        title,
        kind: 'sidequest',
        reason: 'autonomous_sidequest_auto_snooze',
        snoozedUntil,
      });
    }
  }
  return targets;
}

async function rpc(socket, id, tag, payload = {}, timeoutMs = 15000) {
  if (socket.readyState !== WebSocket.OPEN) {
    throw new Error(`T3 RPC socket not open (${tag})`);
  }
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => finish(new Error(`T3 RPC timed out (${tag})`)), timeoutMs);
    const finish = (error, value) => {
      clearTimeout(timer);
      socket.removeEventListener('message', message);
      socket.removeEventListener('error', failed);
      socket.removeEventListener('close', failed);
      error ? reject(error) : resolve(value);
    };
    const failed = () => finish(new Error(`T3 RPC connection ended (${tag})`));
    const message = event => {
      try {
        for (const line of String(event.data).trim().split('\n')) {
          if (!line) continue;
          const frame = JSON.parse(line);
          if (frame._tag === 'Defect') {
            finish(new Error(`T3 RPC protocol defect (${tag})${formatExitCause(frame)}`));
            return;
          }
          if (frame._tag !== 'Exit' || String(frame.requestId) !== id) continue;
          finish(
            frame.exit?._tag === 'Success'
              ? null
              : new Error(`T3 RPC rejected ${tag}${formatExitCause(frame.exit)}`),
            frame.exit?.value,
          );
          return;
        }
      } catch {
        finish(new Error('Invalid T3 RPC response'));
      }
    };
    socket.addEventListener('message', message);
    socket.addEventListener('error', failed);
    socket.addEventListener('close', failed);
    socket.send(JSON.stringify({ _tag: 'Request', id, tag, payload, headers: [] }) + '\n');
  });
}

async function loadOperateSession(sessionFile) {
  if (!sessionFile) throw new Error('A dedicated snooze-keeper session file is required');
  const info = await stat(sessionFile);
  if ((info.mode & 0o077) !== 0 || info.uid !== process.getuid()) {
    throw new Error('The snooze-keeper session file must be owned by this user with mode 0600');
  }
  const session = JSON.parse(await readFile(sessionFile, 'utf8'));
  if (
    !hasExactOperateScopes(session.scopes) ||
    typeof session.token !== 'string' ||
    !session.token ||
    !(Date.parse(session.expiresAt) > Date.now())
  ) {
    throw new Error(
      'A valid, unexpired session scoped strictly to orchestration:read + orchestration:operate is required',
    );
  }
  return { token: session.token, mtimeMs: info.mtimeMs };
}

async function appendAuditLog(logFile, entry) {
  if (!logFile) return;
  await mkdir(dirname(logFile), { recursive: true, mode: 0o700 });
  await appendFile(logFile, JSON.stringify(entry) + '\n', { mode: 0o600 });
  await chmod(logFile, 0o600).catch(() => {});
}

export function createSnoozeKeeper({
  baseDir = process.env.T3CODE_HOME?.trim() || join(homedir(), '.t3'),
  sessionFile = process.env.T3_SNOOZE_SESSION_FILE?.trim() ||
    join(homedir(), '.local/state/t3-placement-mcp/snooze-session.json'),
  logFile = process.env.T3_SNOOZE_LOG_FILE?.trim() ||
    join(homedir(), '.local/state/t3-placement-mcp/snooze-keeper.jsonl'),
  snoozeSidequests = process.env.T3_SNOOZE_SIDEQUESTS !== '0',
  snoozedUntil = INDEFINITE_SNOOZE_UNTIL,
  timeoutMs = 15000,
  origin: explicitOrigin = null,
} = {}) {
  let verifiedKey = null;

  async function resolveOrigin() {
    if (explicitOrigin) return validateLoopbackOrigin(explicitOrigin);
    const runtime = JSON.parse(
      await readFile(join(baseDir, 'userdata/server-runtime.json'), 'utf8'),
    );
    return validateLoopbackOrigin(runtime.origin);
  }

  async function reconcileOnce({ nowMs = Date.now(), skipThreadIds = null } = {}) {
    const [origin, session] = await Promise.all([
      resolveOrigin(),
      loadOperateSession(sessionFile),
    ]);
    const headers = {
      Authorization: 'Bearer ' + session.token,
      'x-t3-orchestration-protocol': '2',
    };
    const request = async (path, method = 'GET') => {
      const response = await fetch(new URL(path, origin), {
        method,
        headers,
        signal: AbortSignal.timeout(timeoutMs),
        redirect: 'error',
      });
      if (!response.ok) throw new Error(`T3 request ${path} failed: HTTP ${response.status}`);
      return response.json();
    };

    const cacheKey = `${origin.href}|${session.mtimeMs}`;
    if (verifiedKey !== cacheKey) {
      const authenticated = await request('/api/auth/session');
      if (!authenticated.authenticated || !hasExactOperateScopes(authenticated.scopes)) {
        throw new Error(
          'T3 server rejected snooze-keeper session (must be strictly orchestration:read + orchestration:operate)',
        );
      }
      verifiedKey = cacheKey;
    }

    const shell = await request(
      '/api/orchestration/shell?omitIdleSubagents=true&omitOlderSettled=true',
    );
    const allTargets = selectThreadsToSnooze(shell.threads, {
      snoozeSidequests,
      snoozedUntil,
    });
    const targets = skipThreadIds
      ? allTargets.filter(t => !skipThreadIds.has(t.threadId))
      : allTargets;
    if (targets.length === 0) {
      return {
        checked: Array.isArray(shell.threads) ? shell.threads.length : 0,
        snoozed: [],
        errors: [],
      };
    }

    const ticket = await request('/api/auth/websocket-ticket/rpc', 'POST');
    const wsUrl = new URL('/ws', origin);
    wsUrl.protocol = origin.protocol === 'https:' ? 'wss:' : 'ws:';
    wsUrl.searchParams.set('orchestrationProtocol', '2');
    wsUrl.searchParams.set('wsTicket', ticket.ticket);

    const socket = new WebSocket(wsUrl);
    const snoozed = [];
    const errors = [];
    try {
      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          socket.close();
          reject(new Error('T3 WebSocket connect timed out'));
        }, timeoutMs);
        socket.addEventListener('open', () => { clearTimeout(timer); resolve(); }, { once: true });
        socket.addEventListener('error', () => { clearTimeout(timer); reject(new Error('T3 WebSocket connect failed')); }, { once: true });
      });

      let reqId = 0;
      for (const target of targets) {
        if (socket.readyState !== WebSocket.OPEN) {
          errors.push({ threadId: target.threadId, error: 'T3 WebSocket closed before dispatch' });
          continue;
        }
        try {
          await rpc(
            socket,
            String(reqId++),
            'orchestration.dispatchCommand',
            {
              type: 'thread.snooze',
              commandId: randomUUID(),
              threadId: target.threadId,
              snoozedUntil: target.snoozedUntil,
            },
            timeoutMs,
          );
          snoozed.push(target);
          await appendAuditLog(logFile, {
            ts: new Date(nowMs).toISOString(),
            ...target,
          }).catch(() => {});
        } catch (err) {
          errors.push({ threadId: target.threadId, error: err?.message ?? String(err) });
        }
      }
    } finally {
      socket.close();
    }

    return {
      checked: Array.isArray(shell.threads) ? shell.threads.length : 0,
      snoozed,
      errors,
    };
  }

  return { reconcileOnce };
}

export function startSnoozeKeeper({
  intervalMs = process.env.T3_SNOOZE_INTERVAL_MS?.trim()
    ? Number(process.env.T3_SNOOZE_INTERVAL_MS)
    : 5000,
  errorBackoffMs = 60_000,
  logger = console,
  ...options
} = {}) {
  const safeIntervalMs = Number.isFinite(intervalMs) && intervalMs >= 1000 ? intervalMs : 5000;
  const keeper = createSnoozeKeeper(options);
  let stopped = false;
  let timer = null;
  let inFlight = null;
  let lastError = null;
  // threadId -> { untilMs, lastMessage } to avoid hammering/spamming on transiently unsnoozable threads.
  const threadBackoff = new Map();

  const scheduleNext = () => {
    if (stopped) return;
    timer = setTimeout(tick, safeIntervalMs);
    timer.unref?.();
  };

  const tick = async () => {
    if (stopped) return;
    const nowMs = Date.now();
    const skipThreadIds = new Set();
    for (const [id, state] of threadBackoff.entries()) {
      if (state.untilMs > nowMs) skipThreadIds.add(id);
      else threadBackoff.delete(id);
    }

    inFlight = (async () => {
      try {
        const result = await keeper.reconcileOnce({ nowMs, skipThreadIds });
        if (lastError !== null) {
          logger.error(`[t3-snooze-keeper] recovered (checked=${result.checked})`);
          lastError = null;
        }
        for (const s of result.snoozed) {
          threadBackoff.delete(s.threadId);
          logger.error(`[t3-snooze-keeper] snoozed ${s.kind} ${s.threadId} (${s.title})`);
        }
        for (const e of result.errors) {
          const prev = threadBackoff.get(e.threadId);
          threadBackoff.set(e.threadId, { untilMs: nowMs + errorBackoffMs, lastMessage: e.error });
          if (prev?.lastMessage !== e.error) {
            logger.error(`[t3-snooze-keeper] failed to snooze ${e.threadId}: ${e.error}`);
          }
        }
      } catch (err) {
        const msg = err?.message ?? String(err);
        if (msg !== lastError) {
          logger.error(`[t3-snooze-keeper] reconcile error: ${msg}`);
          lastError = msg;
        }
      } finally {
        inFlight = null;
        scheduleNext();
      }
    })();
    await inFlight;
  };

  void tick();

  return {
    async stop() {
      stopped = true;
      if (timer) clearTimeout(timer);
      timer = null;
      if (inFlight) await inFlight.catch(() => {});
    },
  };
}

function isMainModule() {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isMainModule()) {
  if (process.argv.includes('--once')) {
    const keeper = createSnoozeKeeper();
    keeper
      .reconcileOnce()
      .then(result => {
        console.log(JSON.stringify(result));
        if (result.errors.length > 0) process.exitCode = 1;
      })
      .catch(err => {
        console.error(err?.message ?? String(err));
        process.exitCode = 1;
      });
  } else {
    const handle = startSnoozeKeeper();
    const keepAlive = setInterval(() => {}, 60_000);
    let shuttingDown = false;
    const shutdown = () => {
      if (shuttingDown) return;
      shuttingDown = true;
      clearInterval(keepAlive);
      const force = setTimeout(() => process.exit(0), 2000);
      force.unref?.();
      void handle.stop().finally(() => {
        clearTimeout(force);
        process.exit(0);
      });
    };
    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);
  }
}
