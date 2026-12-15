import { existsSync, realpathSync } from 'node:fs';
import { appendFile, chmod, mkdir, readFile, stat } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const INDEFINITE_SNOOZE_UNTIL = '9999-12-31T23:59:59.000Z';

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);
const REQUIRED_SCOPES = new Set(['orchestration:read', 'orchestration:operate']);
const SUB_TITLE_RE = /^(?:↳(?:\s|$)|sub:)/i;
const AUTH_ERROR_RE = /unauth|forbidden|invalid session|expired|401|403/i;
const SHELL_PATH = '/api/orchestration/shell?omitIdleSubagents=true&omitOlderSettled=true';
const MAX_CONCURRENT_RENAMES = 4;
const PROVENANCE_COOLDOWN_MS = 10 * 60_000;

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

    // If Jamie has ever typed directly into this thread, leave it visible.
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
    }
  }
  return targets;
}

// coord launch keys (`sub:<init>/<scope> <what>` etc., no space after the colon) and the role glyph each
// launched thread is renamed to. Mirrors coord's `launch_key` and `normalize_key`: whitespace is Unicode
// White_Space (Rust `char::is_whitespace`), the key has no backslash, and a sub key is `<initiative>/<scope>`.
const LAUNCH_KEY_RE = /^(main|sidequest|incident|sub):([^\p{White_Space}]+)(?:\p{White_Space}+([\s\S]*))?$/iu;
const EDGE_WS_RE = /^\p{White_Space}+|\p{White_Space}+$/gu;
const INNER_WS_RE = /\p{White_Space}+/gu;
const ROLE_GLYPHS = { main: '◆', sidequest: '◇', incident: '⚠', sub: '↳' };

/** coord's key normalization: NFC, invisible characters dropped, whitespace collapsed, lower case. */
function normalizeKey(key) {
  return key
    .normalize('NFC')
    .replace(/[​-‍⁠﻿]/g, '')
    .replace(INNER_WS_RE, ' ')
    .replace(EDGE_WS_RE, '')
    .toLowerCase();
}

/** `{ kind, key, title }` (normalized key, role-glyph title) for a raw coord launch-key title, or null. */
export function parseLaunchTitle(rawTitle) {
  const trimmed = typeof rawTitle === 'string' ? rawTitle.replace(EDGE_WS_RE, '') : '';
  const match = LAUNCH_KEY_RE.exec(trimmed);
  if (!match) return null;
  const kind = match[1].toLowerCase();
  const rawKey = match[2];
  const what = (match[3] ?? '').replace(INNER_WS_RE, ' ').replace(EDGE_WS_RE, '');
  if (rawKey.includes('\\')) return null;
  if (kind === 'sub') {
    const rawParts = rawKey.split('/');
    const parts = rawParts.map(normalizeKey);
    if (parts.length !== 2 || !parts[0] || !parts[1]) return null;
    const scope = rawParts[1];
    return {
      kind,
      key: parts.join('/'),
      title: what ? `${ROLE_GLYPHS.sub} ${scope}: ${what}` : `${ROLE_GLYPHS.sub} ${scope}`,
    };
  }
  const key = normalizeKey(rawKey);
  if (!key) return null;
  return { kind, key, title: `${ROLE_GLYPHS[kind]} ${what || rawKey}` };
}

/**
 * Agent-launched top-level threads still titled with a raw coord launch key: rename candidates. Unlike
 * snoozing, renaming ignores snooze state and user messages, since the raw key is never a wanted title. A
 * candidate is renamed only after coord confirms the thread owns that key (`coordOwnedKeys`).
 */
export function selectThreadsToRename(threads) {
  if (!Array.isArray(threads)) return [];
  const targets = [];
  for (const thread of threads) {
    if (!thread || typeof thread.id !== 'string' || !thread.id) continue;
    if (thread.deletedAt != null || thread.archivedAt != null) continue;
    if (thread.settledAt != null || thread.settledOverride === 'settled') continue;
    if (isNestedChildThread(thread)) continue;
    if (thread.createdBy !== 'agent') continue;
    const parsed = parseLaunchTitle(thread.title);
    if (!parsed) continue;
    targets.push({
      threadId: thread.id,
      from: thread.title,
      title: parsed.title,
      coordKey: `${parsed.kind}:${parsed.key}`,
      reason: 'role_glyph_rename',
    });
  }
  return targets;
}

/** coord's bead id for a normalized `kind:key`: `coord-ini-` and the FNV-1a 64 of its UTF-8 bytes, as hex. */
export function coordKeyId(kindKey) {
  let h = 0xcbf29ce484222325n;
  for (const b of new TextEncoder().encode(kindKey)) h = BigInt.asUintN(64, (h ^ BigInt(b)) * 0x100000001b3n);
  return `coord-ini-${h.toString(16).padStart(16, '0')}`;
}

/**
 * The `kind:key` entries listed under `keys:` in `coord status` output (`  <kind>:<key> <bead-id> <title>`). A
 * key may contain spaces, so a row's key is the prefix whose own bead id follows it: no other split can match,
 * which makes the read exact. Throws when coord reports a registry error there (`keys: <error>`), so an outage is
 * a failed lookup, not "owns nothing".
 */
export function parseCoordStatusKeys(stdout) {
  const keys = new Set();
  let inKeys = false;
  for (const line of String(stdout).split('\n')) {
    if (line.startsWith('keys:')) {
      const rest = line.slice('keys:'.length).trim();
      if (rest === 'none') return keys;
      if (rest) throw new Error(`coord status: ${rest}`);
      inKeys = true;
      continue;
    }
    if (line.startsWith('registry:')) throw new Error(`coord status: ${line}`);
    if (!inKeys) continue;
    if (!/^\s+(?:main|sidequest|incident|sub):/.test(line)) break;
    const tokens = line.trim().split(' ');
    const splits = [];
    for (let i = 1; i < tokens.length; i += 1) {
      const kindKey = tokens.slice(0, i).join(' ');
      if (tokens[i] === coordKeyId(kindKey)) splits.push(kindKey);
    }
    // A key that itself contains a shorter key's id reads two ways: vouch for neither.
    if (splits.length === 1) keys.add(splits[0]);
  }
  if (!inKeys) throw new Error('coord status printed no keys line');
  return keys;
}

/** `$COORD_BIN`, else the mise shim (as the coord hooks resolve it; daemons may lack mise on PATH), else `coord`. */
function defaultCoordBin() {
  const explicit = process.env.COORD_BIN?.trim();
  if (explicit) return explicit;
  const shim = join(homedir(), '.local/share/mise/shims/coord');
  return existsSync(shim) ? shim : 'coord';
}

/**
 * The coord keys `threadId` owns in the shared registry (`coord status` as that thread): the provenance that a
 * raw-key title came from a coord launch. Rejects on any coord failure, and nothing is renamed then.
 * shortcut: during a registry outage coord may answer from its read cache, even an expired entry, so a key
 * closed or reassigned on another host since then can still vouch for a rename; acceptable for a title,
 * upgrade if coord grows a no-cache status read.
 */
export function coordOwnedKeys(threadId, { coordBin = 'coord', timeoutMs = 10_000 } = {}) {
  const env = { ...process.env, T3CODE_THREAD_ID: threadId };
  return new Promise((resolve, reject) => {
    // SIGKILL, so a wrapper that ignores SIGTERM can't hold a lookup open past the timeout.
    execFile(coordBin, ['status'], { env, timeout: timeoutMs, killSignal: 'SIGKILL' }, (err, stdout) => {
      if (err) return reject(err);
      try {
        resolve(parseCoordStatusKeys(stdout));
      } catch (parseErr) {
        reject(parseErr);
      }
    });
  });
}

function renameCommand(target) {
  return {
    type: 'thread.metadata.update',
    commandId: randomUUID(),
    threadId: target.threadId,
    title: target.title,
  };
}

async function readRenameThread(request, threadId) {
  try {
    const fresh = await request(`/api/orchestration/threads/${encodeURIComponent(threadId)}/bounded`);
    const thread = fresh.projection?.thread;
    return thread?.id === threadId ? thread : null;
  } catch (err) {
    if (err.status === 404) return null;
    throw err;
  }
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
  const expiresAtMs = Date.parse(session.expiresAt);
  if (
    !hasExactOperateScopes(session.scopes) ||
    typeof session.token !== 'string' ||
    !session.token ||
    !(expiresAtMs > Date.now())
  ) {
    throw new Error(
      'A valid, unexpired session scoped strictly to orchestration:read + orchestration:operate is required',
    );
  }
  return { token: session.token, mtimeMs: info.mtimeMs, expiresAtMs };
}

async function appendAuditLog(logFile, entry) {
  if (!logFile) return;
  await mkdir(dirname(logFile), { recursive: true, mode: 0o700 });
  await appendFile(logFile, JSON.stringify(entry) + '\n', { mode: 0o600 });
  await chmod(logFile, 0o600).catch(() => {});
}

async function openWebSocket(wsUrl, timeoutMs) {
  const socket = new WebSocket(wsUrl);
  try {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        socket.close();
        reject(new Error('T3 WebSocket connect timed out'));
      }, timeoutMs);
      const cleanup = () => {
        clearTimeout(timer);
        socket.removeEventListener('open', onOpen);
        socket.removeEventListener('error', onError);
        socket.removeEventListener('close', onClose);
      };
      const onOpen = () => { cleanup(); resolve(); };
      const onError = () => { cleanup(); reject(new Error('T3 WebSocket connect failed')); };
      const onClose = () => { cleanup(); reject(new Error('T3 WebSocket closed during connect')); };
      socket.addEventListener('open', onOpen);
      socket.addEventListener('error', onError);
      socket.addEventListener('close', onClose);
    });
    return socket;
  } catch (err) {
    try { socket.close(); } catch {}
    throw err;
  }
}

export function createSnoozeKeeper({
  baseDir = process.env.T3CODE_HOME?.trim() || join(homedir(), '.t3'),
  sessionFile = process.env.T3_SNOOZE_SESSION_FILE?.trim() ||
    join(homedir(), '.local/state/t3-placement-mcp/snooze-session.json'),
  logFile = process.env.T3_SNOOZE_LOG_FILE?.trim() ||
    join(homedir(), '.local/state/t3-placement-mcp/snooze-keeper.jsonl'),
  snoozedUntil = INDEFINITE_SNOOZE_UNTIL,
  timeoutMs = 15000,
  origin: explicitOrigin = null,
  ownedKeys = threadId => coordOwnedKeys(threadId, { coordBin: defaultCoordBin() }),
  logger = console,
} = {}) {
  let verifiedKey = null;

  /** Whether coord's registry shows `target`'s thread owning the key its raw title names. */
  async function isCoordLaunch(target) {
    return (await ownedKeys(target.threadId)).has(target.coordKey);
  }

  async function resolveOrigin() {
    if (explicitOrigin) return validateLoopbackOrigin(explicitOrigin);
    const runtime = JSON.parse(
      await readFile(join(baseDir, 'userdata/server-runtime.json'), 'utf8'),
    );
    return validateLoopbackOrigin(runtime.origin);
  }

  async function prepareConnection() {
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
      if (!response.ok) {
        const error = new Error(`T3 request ${path} failed: HTTP ${response.status}`);
        error.status = response.status;
        throw error;
      }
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

    return { origin, session, request };
  }

  async function connectRpcSocket() {
    const { origin, session, request } = await prepareConnection();
    const ticket = await request('/api/auth/websocket-ticket/rpc', 'POST');
    const wsUrl = new URL('/ws', origin);
    wsUrl.protocol = origin.protocol === 'https:' ? 'wss:' : 'ws:';
    wsUrl.searchParams.set('orchestrationProtocol', '2');
    wsUrl.searchParams.set('wsTicket', ticket.ticket);
    const socket = await openWebSocket(wsUrl, timeoutMs);
    return { socket, origin, session, request };
  }

  function invalidateVerification() {
    verifiedKey = null;
  }

  async function recordAudit(target, nowMs = Date.now()) {
    await appendAuditLog(logFile, {
      ts: new Date(nowMs).toISOString(),
      ...target,
    }).catch(() => {});
  }

  async function reconcileOnce({ nowMs = Date.now(), skipThreadIds = null } = {}) {
    const { origin, request } = await prepareConnection();
    const shell = await request(SHELL_PATH);
    const allTargets = selectThreadsToSnooze(shell.threads, { snoozedUntil });
    const targets = skipThreadIds
      ? allTargets.filter(t => !skipThreadIds.has(t.threadId))
      : allTargets;
    const renames = selectThreadsToRename(shell.threads);
    const checked = Array.isArray(shell.threads) ? shell.threads.length : 0;
    if (targets.length === 0 && renames.length === 0) {
      return { checked, renamed: [], snoozed: [], errors: [] };
    }

    const ticket = await request('/api/auth/websocket-ticket/rpc', 'POST');
    const wsUrl = new URL('/ws', origin);
    wsUrl.protocol = origin.protocol === 'https:' ? 'wss:' : 'ws:';
    wsUrl.searchParams.set('orchestrationProtocol', '2');
    wsUrl.searchParams.set('wsTicket', ticket.ticket);

    const socket = await openWebSocket(wsUrl, timeoutMs);
    const renamed = [];
    const snoozed = [];
    const errors = [];
    try {
      let reqId = 0;
      const dispatch = async (target, command, done) => {
        if (socket.readyState !== WebSocket.OPEN) {
          errors.push({ threadId: target.threadId, error: 'T3 WebSocket closed before dispatch' });
          return;
        }
        try {
          await rpc(socket, String(reqId++), 'orchestration.dispatchCommand', command, timeoutMs);
          done.push(target);
          await recordAudit(target, nowMs);
        } catch (err) {
          errors.push({ threadId: target.threadId, error: err?.message ?? String(err) });
        }
      };
      // Snoozes first, straight after the shell read they were selected from; the slower coord lookups for
      // renames come after, so they can't widen the window in which a snooze target changes.
      for (const target of targets) {
        await dispatch(
          target,
          {
            type: 'thread.snooze',
            commandId: randomUUID(),
            threadId: target.threadId,
            snoozedUntil: target.snoozedUntil,
          },
          snoozed,
        );
      }
      for (const target of renames) {
        try {
          // Snoozing advances updatedAt, so take the baseline after those writes.
          const baseline = await readRenameThread(request, target.threadId);
          if (selectThreadsToRename([baseline])[0]?.from !== target.from) continue;
          if (!(await isCoordLaunch(target))) continue;
          const current = await readRenameThread(request, target.threadId);
          if (current && current.updatedAt !== baseline.updatedAt) {
            logger.error(`[t3-snooze-keeper] skipped rename for ${target.threadId} because its revision changed during ownership lookup`);
            continue;
          }
          if (selectThreadsToRename([current])[0]?.from !== target.from) continue;
        } catch (err) {
          errors.push({ threadId: target.threadId, error: err?.message ?? String(err) });
          continue;
        }
        await dispatch(target, renameCommand(target), renamed);
      }
    } finally {
      socket.close();
    }

    return { checked, renamed, snoozed, errors };
  }

  return {
    reconcileOnce,
    isCoordLaunch,
    connectRpcSocket,
    invalidateVerification,
    recordAudit,
    snoozedUntil,
    timeoutMs,
    sessionFile,
  };
}

export function startSnoozeKeeper({
  heartbeatMs = process.env.T3_SNOOZE_HEARTBEAT_MS?.trim()
    ? Number(process.env.T3_SNOOZE_HEARTBEAT_MS)
    : 30_000,
  reconnectBaseMs = 1000,
  reconnectMaxMs = 30_000,
  echoWindowMs = 1500,
  errorBackoffMs = 60_000,
  provenanceRetries = 5,
  provenanceRetryMs = 2000,
  logger = console,
  ...options
} = {}) {
  const safeHeartbeatMs = Number.isFinite(heartbeatMs) && heartbeatMs >= 50 ? heartbeatMs : 30_000;
  const safeReconnectBaseMs =
    Number.isFinite(reconnectBaseMs) && reconnectBaseMs >= 20 ? reconnectBaseMs : 1000;
  const safeReconnectMaxMs =
    Number.isFinite(reconnectMaxMs) && reconnectMaxMs >= safeReconnectBaseMs
      ? reconnectMaxMs
      : 30_000;
  const safeEchoWindowMs = Number.isFinite(echoWindowMs) && echoWindowMs >= 50 ? echoWindowMs : 1500;
  const keeper = createSnoozeKeeper(options);

  let stopped = false;
  let reconnectTimer = null;
  let reconnectDelayMs = safeReconnectBaseMs;
  let activeSocket = null;
  let activeSubId = null;
  let activeLoop = null;
  let lastError = null;
  let hasConnectedOnce = false;
  // Lookups from a closed socket still occupy their slots until they complete.
  let activeRenames = 0;
  let drainCurrentRenames = null;

  // threadId -> { untilMs, lastMessage } across reconnects so persistently failing threads don't spam.
  const threadBackoff = new Map();

  function logErrorOnce(msg) {
    if (msg !== lastError) {
      logger.error(`[t3-snooze-keeper] ${msg}`);
      lastError = msg;
    }
  }

  function scheduleReconnect() {
    if (stopped) return;
    const jitter = reconnectDelayMs * (0.85 + Math.random() * 0.3);
    const delay = Math.min(safeReconnectMaxMs, Math.max(20, Math.round(jitter)));
    reconnectDelayMs = Math.min(safeReconnectMaxMs, reconnectDelayMs * 2);
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      void connectAndStream();
    }, delay);
    reconnectTimer.unref?.();
  }

  async function connectAndStream() {
    if (stopped) return;
    const loop = (async () => {
      let conn;
      try {
        conn = await keeper.connectRpcSocket();
      } catch (err) {
        logErrorOnce(`connect error: ${err?.message ?? String(err)}`);
        scheduleReconnect();
        return;
      }

      if (stopped) {
        try { conn.socket.close(); } catch {}
        return;
      }

      const { socket, session, request } = conn;
      const subId = 'sub-0';
      activeSocket = socket;
      activeSubId = subId;

      let reqSeq = 1;
      let awaitingPong = false;
      let snapshotReceived = false;
      const pendingRpcs = new Map();
      const inFlightThreads = new Set();
      const sawSnoozeEchoDuringFlight = new Set();
      const awaitingSnoozeEcho = new Map(); // threadId -> timeout handle
      const deferredCandidate = new Map(); // threadId -> latest thread object
      const activeDispatches = new Set();

      const clearEchoTimer = threadId => {
        const t = awaitingSnoozeEcho.get(threadId);
        if (t) {
          clearTimeout(t);
          awaitingSnoozeEcho.delete(threadId);
        }
      };

      const failAllPending = reason => {
        for (const [id, entry] of pendingRpcs.entries()) {
          clearTimeout(entry.timer);
          pendingRpcs.delete(id);
          entry.reject(new Error(reason));
        }
      };

      const sendRpc = (tag, payload) => {
        if (socket.readyState !== WebSocket.OPEN) {
          return Promise.reject(new Error(`T3 RPC socket not open (${tag})`));
        }
        const id = `cmd-${reqSeq++}`;
        return new Promise((resolve, reject) => {
          const timer = setTimeout(() => {
            pendingRpcs.delete(id);
            reject(new Error(`T3 RPC timed out (${tag})`));
          }, keeper.timeoutMs);
          timer.unref?.();
          pendingRpcs.set(id, { resolve, reject, timer, tag });
          try {
            socket.send(JSON.stringify({ _tag: 'Request', id, tag, payload, headers: [] }) + '\n');
          } catch (err) {
            clearTimeout(timer);
            pendingRpcs.delete(id);
            reject(err);
          }
        });
      };

      // Keep only active jobs and the state needed to suppress echoes or pace exhausted retries.
      const renames = new Map();
      const queuedRenames = new Set();
      const renamedFrom = new Map();
      const exhaustedFrom = new Map();
      let closed = false;
      const finishRename = threadId => {
        clearTimeout(renames.get(threadId)?.timer);
        renames.delete(threadId);
        queuedRenames.delete(threadId);
      };
      const forgetRename = threadId => {
        finishRename(threadId);
        renamedFrom.delete(threadId);
        exhaustedFrom.delete(threadId);
      };
      const queueRename = (threadId, entry) => {
        const { target } = entry;
        if (!target || renamedFrom.get(threadId) === target.from) {
          finishRename(threadId);
        } else {
          queuedRenames.add(threadId);
        }
      };
      const drainRenames = () => {
        while (!closed && !stopped && socket.readyState === WebSocket.OPEN &&
          activeRenames < MAX_CONCURRENT_RENAMES && queuedRenames.size > 0) {
          const threadId = queuedRenames.values().next().value;
          queuedRenames.delete(threadId);
          runRename(threadId);
        }
      };
      const waitThenRun = (threadId, entry, delayMs) => {
        entry.busy = true;
        entry.timer = setTimeout(() => {
          entry.busy = false;
          entry.timer = null;
          queueRename(threadId, entry);
          drainRenames();
        }, Math.max(20, delayMs));
        entry.timer.unref?.();
      };
      const runRename = threadId => {
        const entry = renames.get(threadId);
        const { target, generation, updatedAt } = entry;
        const exhausted = exhaustedFrom.get(threadId);
        const backoffKey = `rename:${threadId}`;
        const backoff = threadBackoff.get(backoffKey);
        if (backoff && backoff.untilMs > Date.now()) {
          waitThenRun(threadId, entry, backoff.untilMs - Date.now());
          return;
        }
        const jobIsCurrent = () =>
          !closed && !stopped && socket.readyState === WebSocket.OPEN &&
          renames.get(threadId) === entry;
        entry.revisionChanged = false;
        entry.busy = true;
        activeRenames += 1;
        void (async () => {
          let next = null;
          const observationChanged = () => {
            if (!jobIsCurrent() || entry.generation !== generation) return true;
            if (!entry.revisionChanged) return false;
            // Agent output also advances updatedAt, so use the backoff without spending an ownership miss.
            next = provenanceRetryMs;
            return true;
          };
          const failed = msg => {
            if (!jobIsCurrent() || entry.generation !== generation) return;
            const prev = threadBackoff.get(backoffKey);
            threadBackoff.set(backoffKey, { untilMs: Date.now() + errorBackoffMs, lastMessage: msg });
            if (prev?.lastMessage !== msg) logger.error(`[t3-snooze-keeper] failed to rename ${threadId}: ${msg}`);
            next = errorBackoffMs;
          };
          try {
            let owned;
            try {
              owned = await keeper.isCoordLaunch(target);
            } catch (err) {
              failed(`coord status: ${err?.message ?? String(err)}`);
              return;
            }
            if (observationChanged()) return;
            if (!owned) {
              if (exhausted) return;
              // coord claims a launch's key in the background, so the claim can trail the thread.
              entry.misses += 1;
              if (entry.misses <= provenanceRetries) next = provenanceRetryMs * 2 ** (entry.misses - 1);
              else {
                exhaustedFrom.set(threadId, { from: target.from, untilMs: Date.now() + PROVENANCE_COOLDOWN_MS });
                logger.error(`[t3-snooze-keeper] ownership retries exhausted for ${threadId} (${target.from})`);
                finishRename(threadId);
              }
              return;
            }
            try {
              const current = await readRenameThread(request, threadId);
              if (observationChanged()) return;
              if (selectThreadsToRename([current])[0]?.from !== target.from) {
                // The shell stream can deduplicate a return to the raw title.
                if (entry.recheckedMismatch) finishRename(threadId);
                else {
                  entry.recheckedMismatch = true;
                  next = provenanceRetryMs;
                }
                return;
              }
              if (current.updatedAt !== updatedAt) {
                // Use the fresh revision even when the shell stream never delivers it.
                entry.updatedAt = current.updatedAt;
                next = provenanceRetryMs;
                return;
              }
              // shortcut: state can change after this read, until metadata.update supports compare-and-set.
              await sendRpc('orchestration.dispatchCommand', renameCommand(target));
            } catch (err) {
              failed(err?.message ?? String(err));
              return;
            }
            if (jobIsCurrent()) {
              renamedFrom.set(threadId, target.from);
              threadBackoff.delete(backoffKey);
            }
            logger.error(`[t3-snooze-keeper] renamed ${threadId} (${target.from} -> ${target.title})`);
            await keeper.recordAudit(target, Date.now());
          } finally {
            entry.busy = false;
            if (jobIsCurrent()) {
              if (exhausted && exhaustedFrom.get(threadId) === exhausted) {
                // Probes after exhaustion get one attempt per cooldown, even on a stale observation or error.
                exhausted.untilMs = Date.now() + PROVENANCE_COOLDOWN_MS;
                finishRename(threadId);
              } else if (next !== null) waitThenRun(threadId, entry, next);
              else queueRename(threadId, entry);
            }
            activeRenames -= 1;
            drainCurrentRenames?.();
          }
        })();
        // Not in activeDispatches: a slow coord lookup must not hold up a reconnect or shutdown. A job that
        // outlives its connection stops at `closed`, and the next snapshot starts it again.
      };
      drainCurrentRenames = drainRenames;
      const evaluateRenames = threads => {
        if (stopped || closed) return;
        const candidates = new Map(selectThreadsToRename(threads).map(t => [t.threadId, t]));
        for (const thread of threads) {
          if (!thread || typeof thread.id !== 'string') continue;
          const { id, updatedAt } = thread;
          const target = candidates.get(id);
          const exhausted = exhaustedFrom.get(id);
          const coolingDown = exhausted && exhausted.from === thread.title && exhausted.untilMs > Date.now();
          if (exhausted && exhausted.from !== thread.title) exhaustedFrom.delete(id);
          let entry = renames.get(id);
          if (entry) {
            if (entry.target?.from !== target?.from) {
              entry.generation += 1;
              entry.misses = 0;
              entry.recheckedMismatch = false;
            }
            entry.target = target;
            if (entry.updatedAt !== updatedAt) entry.revisionChanged = true;
            entry.updatedAt = updatedAt;
          } else if (target && renamedFrom.get(id) !== target.from && !coolingDown) {
            entry = { target, updatedAt, generation: 0, busy: false, misses: 0 };
            renames.set(id, entry);
          } else continue;
          if (!entry.busy) queueRename(id, entry);
        }
        drainRenames();
      };

      const evaluateThreads = threads => {
        if (stopped || socket.readyState !== WebSocket.OPEN) return;
        const targets = selectThreadsToSnooze(threads, { snoozedUntil: keeper.snoozedUntil });
        if (targets.length === 0) return;

        const byId = new Map();
        for (const t of threads) {
          if (t && typeof t.id === 'string') byId.set(t.id, t);
        }

        const nowMs = Date.now();
        for (const target of targets) {
          const { threadId } = target;
          const backoff = threadBackoff.get(threadId);
          if (backoff) {
            if (backoff.untilMs > nowMs) continue;
            threadBackoff.delete(threadId);
          }
          if (inFlightThreads.has(threadId) || awaitingSnoozeEcho.has(threadId)) {
            deferredCandidate.set(threadId, byId.get(threadId));
            continue;
          }

          inFlightThreads.add(threadId);
          sawSnoozeEchoDuringFlight.delete(threadId);
          deferredCandidate.delete(threadId);

          const work = (async () => {
            try {
              await sendRpc('orchestration.dispatchCommand', {
                type: 'thread.snooze',
                commandId: randomUUID(),
                threadId,
                snoozedUntil: target.snoozedUntil,
              });
              threadBackoff.delete(threadId);
              logger.error(`[t3-snooze-keeper] snoozed ${target.kind} ${threadId} (${target.title})`);
              await keeper.recordAudit(target, Date.now());

              const echoAlreadySeen = sawSnoozeEchoDuringFlight.delete(threadId);
              inFlightThreads.delete(threadId);

              if (echoAlreadySeen) {
                const pending = deferredCandidate.get(threadId);
                deferredCandidate.delete(threadId);
                if (pending) evaluateThreads([pending]);
              } else if (!stopped && socket.readyState === WebSocket.OPEN) {
                const timer = setTimeout(() => {
                  awaitingSnoozeEcho.delete(threadId);
                  const pending = deferredCandidate.get(threadId);
                  deferredCandidate.delete(threadId);
                  if (pending) evaluateThreads([pending]);
                }, safeEchoWindowMs);
                timer.unref?.();
                awaitingSnoozeEcho.set(threadId, timer);
              }
            } catch (err) {
              inFlightThreads.delete(threadId);
              sawSnoozeEchoDuringFlight.delete(threadId);
              deferredCandidate.delete(threadId);
              if (stopped) return;
              const msg = err?.message ?? String(err);
              const isTransportDrop =
                socket.readyState !== WebSocket.OPEN || /WebSocket|socket not open/i.test(msg);
              if (!isTransportDrop) {
                const prev = threadBackoff.get(threadId);
                threadBackoff.set(threadId, {
                  untilMs: Date.now() + errorBackoffMs,
                  lastMessage: msg,
                });
                if (prev?.lastMessage !== msg) {
                  logger.error(`[t3-snooze-keeper] failed to snooze ${threadId}: ${msg}`);
                }
              }
              if (AUTH_ERROR_RE.test(msg)) {
                keeper.invalidateVerification();
                try { socket.close(); } catch {}
              }
            }
          })();

          activeDispatches.add(work);
          void work.finally(() => activeDispatches.delete(work));
        }
      };

      const markStreamHealthy = checked => {
        if (!snapshotReceived) {
          snapshotReceived = true;
          reconnectDelayMs = safeReconnectBaseMs;
          if (lastError !== null) {
            logger.error(`[t3-snooze-keeper] recovered shell stream (checked=${checked})`);
            lastError = null;
          } else if (!hasConnectedOnce) {
            hasConnectedOnce = true;
            logger.error(`[t3-snooze-keeper] subscribed to shell stream (checked=${checked})`);
          }
        }
      };

      const handleStreamItem = item => {
        if (!item || typeof item !== 'object') return;
        if (item.kind === 'snapshot') {
          if (item.resolvedRepositoryIdentityRoots !== undefined || !Array.isArray(item.snapshot?.threads)) return;
          const { threads } = item.snapshot;
          markStreamHealthy(threads.length);
          // Rename backoff outlives a connection; drop entries for threads the fresh snapshot no longer has.
          const present = new Set(threads.map(t => t?.id));
          for (const key of threadBackoff.keys()) {
            if (key.startsWith('rename:') && !present.has(key.slice('rename:'.length))) threadBackoff.delete(key);
          }
          for (const threadIds of [renames.keys(), renamedFrom.keys(), exhaustedFrom.keys()]) {
            for (const threadId of threadIds) {
              if (!present.has(threadId)) forgetRename(threadId);
            }
          }
          evaluateRenames(threads);
          evaluateThreads(threads);
          return;
        }
        if (item.kind === 'thread.updated') {
          markStreamHealthy(1);
          const thread = item.thread;
          if (!thread || typeof thread.id !== 'string') return;
          if (item.location !== 'active') {
            clearEchoTimer(thread.id);
            deferredCandidate.delete(thread.id);
            threadBackoff.delete(thread.id);
            threadBackoff.delete(`rename:${thread.id}`);
            forgetRename(thread.id);
            return;
          }
          evaluateRenames([thread]);
          if (thread.snoozedUntil != null) {
            clearEchoTimer(thread.id);
            deferredCandidate.delete(thread.id);
            if (inFlightThreads.has(thread.id)) {
              sawSnoozeEchoDuringFlight.add(thread.id);
            }
            return;
          }
          evaluateThreads([thread]);
          return;
        }
        if (item.kind === 'thread.removed' && typeof item.threadId === 'string') {
          clearEchoTimer(item.threadId);
          deferredCandidate.delete(item.threadId);
          threadBackoff.delete(item.threadId);
          threadBackoff.delete(`rename:${item.threadId}`);
          forgetRename(item.threadId);
        }
      };

      const closePromise = new Promise(resolve => {
        let done = false;
        const finish = reason => {
          if (done) return;
          done = true;
          resolve(reason);
        };

        const heartbeat = setInterval(async () => {
          if (stopped || socket.readyState !== WebSocket.OPEN) return;
          if (Date.now() >= session.expiresAtMs) {
            keeper.invalidateVerification();
            logErrorOnce('snooze-keeper session expired; reconnecting to reload credentials');
            try { socket.close(); } catch {}
            return;
          }
          // If the session file was rotated on disk, reconnect smoothly to pick up the fresh token.
          try {
            const info = await stat(keeper.sessionFile);
            if (info.mtimeMs !== session.mtimeMs) {
              keeper.invalidateVerification();
              socket.close();
              return;
            }
          } catch {}
          if (awaitingPong) {
            logErrorOnce('shell stream heartbeat timed out; reconnecting');
            try { socket.close(); } catch {}
            return;
          }
          awaitingPong = true;
          try {
            socket.send(JSON.stringify({ _tag: 'Ping' }) + '\n');
          } catch {
            try { socket.close(); } catch {}
          }
        }, safeHeartbeatMs);
        heartbeat.unref?.();

        const onMessage = event => {
          awaitingPong = false;
          try {
            for (const line of String(event.data).trim().split('\n')) {
              if (!line) continue;
              const frame = JSON.parse(line);
              if (frame._tag === 'Pong') continue;
              if (frame._tag === 'Defect') {
                logErrorOnce(`shell stream protocol defect${formatExitCause(frame)}`);
                try { socket.close(); } catch {}
                return;
              }
              if (frame._tag === 'Chunk' && String(frame.requestId) === subId) {
                if (socket.readyState === WebSocket.OPEN) {
                  socket.send(JSON.stringify({ _tag: 'Ack', requestId: frame.requestId }) + '\n');
                }
                if (Array.isArray(frame.values)) {
                  for (const item of frame.values) handleStreamItem(item);
                }
                continue;
              }
              if (frame._tag === 'Exit') {
                const reqId = String(frame.requestId);
                if (reqId === subId) {
                  if (!stopped) {
                    logErrorOnce(`shell stream ended${formatExitCause(frame.exit)}`);
                    try { socket.close(); } catch {}
                  }
                  return;
                }
                const entry = pendingRpcs.get(reqId);
                if (entry) {
                  clearTimeout(entry.timer);
                  pendingRpcs.delete(reqId);
                  if (frame.exit?._tag === 'Success') {
                    entry.resolve(frame.exit.value);
                  } else {
                    entry.reject(
                      new Error(`T3 RPC rejected ${entry.tag}${formatExitCause(frame.exit)}`),
                    );
                  }
                }
              }
            }
          } catch (err) {
            logErrorOnce(`shell stream parse error: ${err?.message ?? String(err)}`);
            try { socket.close(); } catch {}
          }
        };

        const cleanupAndFinish = reason => {
          clearInterval(heartbeat);
          socket.removeEventListener('message', onMessage);
          socket.removeEventListener('error', onError);
          socket.removeEventListener('close', onClose);
          for (const t of awaitingSnoozeEcho.values()) clearTimeout(t);
          awaitingSnoozeEcho.clear();
          closed = true;
          drainCurrentRenames = null;
          for (const entry of renames.values()) clearTimeout(entry.timer);
          renames.clear();
          queuedRenames.clear();
          renamedFrom.clear();
          exhaustedFrom.clear();
          deferredCandidate.clear();
          failAllPending(reason);
          finish(reason);
        };

        const onError = () => cleanupAndFinish('T3 WebSocket error');
        const onClose = () => cleanupAndFinish('T3 WebSocket closed');

        socket.addEventListener('message', onMessage);
        socket.addEventListener('error', onError);
        socket.addEventListener('close', onClose);

        try {
          socket.send(
            JSON.stringify({
              _tag: 'Request',
              id: subId,
              tag: 'orchestration.subscribeShell',
              payload: {
                omitIdleSubagents: true,
                omitOlderSettled: true,
              },
              headers: [],
            }) + '\n',
          );
        } catch (err) {
          cleanupAndFinish(`subscribeShell send failed: ${err?.message ?? String(err)}`);
        }
      });

      const reason = await closePromise;
      await Promise.allSettled([...activeDispatches]);
      if (activeSocket === socket) {
        activeSocket = null;
        activeSubId = null;
      }
      if (!stopped) {
        logErrorOnce(`shell stream disconnected (${reason}); reconnecting`);
        scheduleReconnect();
      }
    })();

    activeLoop = loop;
    await loop;
    if (activeLoop === loop) activeLoop = null;
  }

  void connectAndStream();

  return {
    async stop() {
      stopped = true;
      if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
      if (activeSocket) {
        try {
          if (activeSocket.readyState === WebSocket.OPEN && activeSubId) {
            activeSocket.send(JSON.stringify({ _tag: 'Interrupt', requestId: activeSubId }) + '\n');
          }
          activeSocket.close();
        } catch {}
      }
      if (activeLoop) {
        await activeLoop.catch(() => {});
      }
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
