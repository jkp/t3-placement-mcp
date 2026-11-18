import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
const exec = promisify(execFile);

async function rpc(socket, id, tag) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => finish(new Error('T3 RPC timed out')), 5000);
    const finish = (error, value) => { clearTimeout(timer); socket.removeEventListener('message', message); socket.removeEventListener('error', failed); socket.removeEventListener('close', failed); error ? reject(error) : resolve(value); };
    const failed = () => finish(new Error('T3 RPC connection ended'));
    const message = event => {
      try {
        for (const line of String(event.data).trim().split('\n')) {
          const frame = JSON.parse(line);
          if (frame._tag !== 'Exit' || String(frame.requestId) !== id) continue;
          finish(frame.exit?._tag === 'Success' ? null : new Error('T3 RPC rejected ' + tag), frame.exit?.value);
        }
      } catch { finish(new Error('Invalid T3 RPC response')); }
    };
    socket.addEventListener('message', message); socket.addEventListener('error', failed); socket.addEventListener('close', failed);
    socket.send(JSON.stringify({ _tag: 'Request', id, tag, payload: {}, headers: [] }) + '\n');
  });
}

export async function collectLocal({ cli = join(homedir(), '.t3/bin/t3'), baseDir = join(homedir(), '.t3') } = {}) {
  const run = args => exec(cli, args, { env: { ...process.env, T3CODE_HOME: baseDir }, timeout: 30000, maxBuffer: 1024 * 1024 });
  const runtime = JSON.parse(await readFile(join(baseDir, 'userdata/server-runtime.json'), 'utf8'));
  const origin = new URL(runtime.origin);
  if (origin.protocol !== 'http:' || !['127.0.0.1', 'localhost', '[::1]'].includes(origin.hostname)) throw new Error('T3 runtime must name a loopback HTTP origin');
  const session = JSON.parse((await run(['auth', 'session', 'issue', '--scope', 'orchestration:read', '--ttl', '2m', '--label', 't3-placement-mcp', '--json'])).stdout);
  let socket;
  try {
    const headers = { Authorization: 'Bearer ' + session.token, 'x-t3-orchestration-protocol': '2' };
    const request = async (path, method = 'GET') => {
      const response = await fetch(new URL(path, origin), { method, headers, signal: AbortSignal.timeout(5000), redirect: 'error' });
      if (!response.ok) throw new Error('T3 read failed: HTTP ' + response.status);
      return response.json();
    };
    const ticket = await request('/api/auth/websocket-ticket/rpc', 'POST');
    const url = new URL('/ws', origin); url.protocol = 'ws:'; url.searchParams.set('orchestrationProtocol', '2'); url.searchParams.set('wsTicket', ticket.ticket);
    socket = new WebSocket(url);
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => { socket.close(); reject(new Error('T3 connection timed out')); }, 5000);
      socket.addEventListener('open', () => { clearTimeout(timer); resolve(); }, { once: true });
      socket.addEventListener('error', () => { clearTimeout(timer); reject(new Error('T3 connection failed')); }, { once: true });
    });
    const config = await rpc(socket, '0', 'server.getConfig');
    const shell = await request('/api/orchestration/shell?omitIdleSubagents=true&omitOlderSettled=true');
    const resources = await rpc(socket, '1', 'server.getHostResources');
    return {
      environmentId: config.environment.environmentId, label: config.hostname, serverVersion: runtime.serverVersion, resources,
      projects: shell.projects.filter(p => p.archivedAt === null).map(p => ({ id: p.id, repository: p.repositoryIdentity?.canonicalKey })),
      providers: config.providers.map(p => ({ instanceId: p.instanceId, enabled: p.enabled, installed: p.installed, status: p.status, auth: p.auth?.status, availability: p.availability, models: p.models.map(m => m.id) })),
      projectOverrides: Object.fromEntries(Object.entries(config.settings.projectSettingsOverrides).map(([id, value]) => [id, { providerInstances: Object.fromEntries(Object.entries(value.providerInstances ?? {}).map(([key, v]) => [key, { enabled: v.enabled }])) }])),
    };
  } finally {
    socket?.close();
    await run(['auth', 'session', 'revoke', session.sessionId]);
  }
}
