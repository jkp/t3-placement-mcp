// Loopback T3 orchestration client shared by snooze-keeper and t3-pr-watch:
// bearer-authenticated HTTP, a WebSocket ticket, and Effect-RPC frames over /ws.
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);
const REQUIRED_SCOPES = new Set(['orchestration:read', 'orchestration:operate']);

export function validateLoopbackOrigin(rawOrigin) {
  const origin = new URL(rawOrigin);
  if (origin.protocol !== 'http:' && origin.protocol !== 'https:') {
    throw new Error('T3 origin must be http: or https:');
  }
  if (!LOOPBACK_HOSTS.has(origin.hostname)) {
    throw new Error(`Only loopback T3 servers are allowed, got ${origin.hostname}`);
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

export function formatExitCause(exit) {
  if (!exit || typeof exit !== 'object') return '';
  const raw = exit.cause ?? exit.error ?? exit.defect;
  if (!raw) return '';
  // Effect causes arrive as [{_tag:'Fail', error:{_tag, message}}]; keep the tag so callers can still
  // match error kinds (snooze-keeper's auth check) while the message stays readable.
  const error = [raw].flat().find(c => typeof c?.error?.message === 'string')?.error;
  const text = error
    ? `${error._tag ? `${error._tag}: ` : ''}${error.message}`
    : typeof raw === 'string' ? raw : JSON.stringify(raw);
  return text ? `: ${text.slice(0, 200)}` : '';
}

export async function rpc(socket, id, tag, payload = {}, timeoutMs = 15000) {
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

export async function openWebSocket(wsUrl, timeoutMs) {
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

/** The loopback origin of the T3 server whose data lives in `baseDir`. */
export async function resolveT3Origin(baseDir) {
  const runtime = JSON.parse(await readFile(join(baseDir, 'userdata/server-runtime.json'), 'utf8'));
  return validateLoopbackOrigin(runtime.origin);
}

/** A JSON fetcher against `origin` that sends `token` as a protocol-2 orchestration bearer. */
export function createT3Request(origin, token, timeoutMs) {
  const headers = {
    Authorization: 'Bearer ' + token,
    'x-t3-orchestration-protocol': '2',
  };
  return async (path, method = 'GET') => {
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
}

/** Opens the orchestration RPC WebSocket with a fresh single-use ticket. */
export async function openRpcSocket(origin, request, timeoutMs) {
  const ticket = await request('/api/auth/websocket-ticket/rpc', 'POST');
  const wsUrl = new URL('/ws', origin);
  wsUrl.protocol = origin.protocol === 'https:' ? 'wss:' : 'ws:';
  wsUrl.searchParams.set('orchestrationProtocol', '2');
  wsUrl.searchParams.set('wsTicket', ticket.ticket);
  return openWebSocket(wsUrl, timeoutMs);
}
