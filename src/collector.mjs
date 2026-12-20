import { readFile, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

async function rpc(socket, id, tag, timeoutMs = 20000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => finish(new Error('T3 RPC timed out')), timeoutMs);
    const finish = (error, value) => {
      clearTimeout(timer);
      socket.removeEventListener('message', message);
      socket.removeEventListener('error', failed);
      socket.removeEventListener('close', failed);
      error ? reject(error) : resolve(value);
    };
    const failed = () => finish(new Error('T3 RPC connection ended'));
    const message = event => {
      try {
        for (const line of String(event.data).trim().split('\n')) {
          const frame = JSON.parse(line);
          if (frame._tag !== 'Exit' || String(frame.requestId) !== id) continue;
          finish(frame.exit?._tag === 'Success' ? null : new Error('T3 RPC rejected ' + tag), frame.exit?.value);
        }
      } catch {
        finish(new Error('Invalid T3 RPC response'));
      }
    };
    socket.addEventListener('message', message);
    socket.addEventListener('error', failed);
    socket.addEventListener('close', failed);
    socket.send(JSON.stringify({ _tag: 'Request', id, tag, payload: {}, headers: [] }) + '\n');
  });
}

export function validateT3Origin(rawOrigin) {
  const origin = new URL(rawOrigin);
  const isLoopback = ['127.0.0.1', 'localhost', '[::1]'].includes(origin.hostname);
  if (origin.protocol === 'https:') return origin;
  if (origin.protocol === 'http:' && isLoopback) return origin;
  throw new Error('T3 origin must be https: or a loopback http: origin');
}

export async function collectLocal({ sessionFile, baseDir = join(homedir(), '.t3'), origin: explicitOrigin, timeoutMs = 20000 } = {}) {
  let serverVersion = null;
  let rawOrigin = explicitOrigin;
  if (!rawOrigin) {
    const runtime = JSON.parse(await readFile(join(baseDir, 'userdata/server-runtime.json'), 'utf8'));
    rawOrigin = runtime.origin;
    serverVersion = runtime.serverVersion ?? null;
  }
  const origin = validateT3Origin(rawOrigin);
  if (!sessionFile) throw new Error('A dedicated read-only session file is required');
  const permissions = await stat(sessionFile);
  if ((permissions.mode & 0o077) !== 0 || permissions.uid !== process.getuid()) throw new Error('The read-only session file must be owned by this user with mode 0600');
  const session = JSON.parse(await readFile(sessionFile, 'utf8'));
  if (session.scopes?.length !== 1 || session.scopes[0] !== 'orchestration:read' || typeof session.token !== 'string' || !session.token || !(Date.parse(session.expiresAt) > Date.now())) {
    throw new Error('A valid, unexpired read-only session is required');
  }
  let socket;
  try {
    const headers = { Authorization: 'Bearer ' + session.token, 'x-t3-orchestration-protocol': '2' };
    const request = async (path, method = 'GET') => {
      const response = await fetch(new URL(path, origin), { method, headers, signal: AbortSignal.timeout(timeoutMs), redirect: 'error' });
      if (!response.ok) throw new Error('T3 read failed: HTTP ' + response.status);
      return response.json();
    };
    const authenticated = await request('/api/auth/session');
    if (!authenticated.authenticated || authenticated.scopes?.length !== 1 || authenticated.scopes[0] !== 'orchestration:read') {
      throw new Error('T3 must verify a dedicated read-only session');
    }
    const ticket = await request('/api/auth/websocket-ticket/rpc', 'POST');
    const url = new URL('/ws', origin);
    url.protocol = origin.protocol === 'https:' ? 'wss:' : 'ws:';
    url.searchParams.set('orchestrationProtocol', '2');
    url.searchParams.set('wsTicket', ticket.ticket);
    socket = new WebSocket(url);
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => { socket.close(); reject(new Error('T3 connection timed out')); }, timeoutMs);
      socket.addEventListener('open', () => { clearTimeout(timer); resolve(); }, { once: true });
      socket.addEventListener('error', () => { clearTimeout(timer); reject(new Error('T3 connection failed')); }, { once: true });
    });
    const [config, shell, resources] = await Promise.all([
      rpc(socket, '0', 'server.getConfig', timeoutMs),
      request('/api/orchestration/shell?omitIdleSubagents=true&omitOlderSettled=true'),
      rpc(socket, '1', 'server.getHostResources', timeoutMs),
    ]);
    // T3 sets lastErrorCode workspace_preparation_failed on a thread whose worktree it could not prepare
    // (e.g. the checkout cannot git fetch origin); keep each project's newest such failure, and when it
    // last provisioned a worktree (dated by the worktree's first thread: subagents and forks share it).
    const provisionFailed = new Map();
    const worktreeCreated = new Map();
    for (const t of shell.threads ?? []) {
      if (t.lastErrorCode === 'workspace_preparation_failed') {
        const at = Date.parse(t.latestRunRequestedAt ?? t.updatedAt);
        if (at > (provisionFailed.get(t.projectId)?.at ?? 0)) provisionFailed.set(t.projectId, { at, threadId: t.id });
      } else if (t.worktreePath) {
        const at = Date.parse(t.createdAt);
        if (!(at >= worktreeCreated.get(t.worktreePath)?.at)) worktreeCreated.set(t.worktreePath, { projectId: t.projectId, at });
      }
    }
    const provisionedAt = new Map();
    for (const { projectId, at } of worktreeCreated.values()) if (at > (provisionedAt.get(projectId) ?? 0)) provisionedAt.set(projectId, at);
    return {
      environmentId: config.environment.environmentId,
      label: config.hostname,
      serverVersion: serverVersion ?? config.serverVersion ?? null,
      resources,
      projects: shell.projects.filter(p => p.archivedAt === null).map(p => ({
        id: p.id,
        repository: p.repositoryIdentity?.canonicalKey,
        provisionFailedAt: provisionFailed.get(p.id)?.at ?? null,
        provisionFailedThreadId: provisionFailed.get(p.id)?.threadId ?? null,
        provisionedAt: provisionedAt.get(p.id) ?? null,
      })),
      providers: config.providers.map(p => ({
        instanceId: p.instanceId,
        driver: p.driver,
        enabled: p.enabled,
        installed: p.installed,
        status: p.status,
        auth: p.auth?.status,
        availability: p.availability,
        models: p.models.flatMap(m => [m.slug, ...(m.aliases ?? [])]),
        // Only the exhaustion facts leave the collector; labels and credit details stay behind.
        usageLimits: p.usageLimits && {
          windows: (p.usageLimits.windows ?? []).map(w => ({ id: w.id, usedPercent: w.usedPercent, resetsAt: w.resetsAt, modelIds: w.modelIds, providerIds: w.providerIds })),
        },
      })),
      projectOverrides: Object.fromEntries(
        Object.entries(config.settings.projectSettingsOverrides).map(([id, value]) => [
          id,
          { providerInstances: Object.fromEntries(Object.entries(value.providerInstances ?? {}).map(([key, v]) => [key, { enabled: v.enabled }])) },
        ]),
      ),
    };
  } finally {
    socket?.close();
  }
}
