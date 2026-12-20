import { createServer } from 'node:http';
import { WebSocketServer } from 'ws';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export async function fixture(t, { failConfig = false, actualScopes = ['orchestration:read'], environmentId = 'local', repositories = ['github.com/example/app'], threads = [] } = {}) {
  const root = await mkdtemp(join(tmpdir(), 't3-placement-'));
  const server = createServer((req, res) => {
    if (req.headers.authorization !== 'Bearer synthetic-token') { res.writeHead(401); res.end(); return; }
    res.setHeader('content-type', 'application/json');
    if (req.url === '/api/auth/session') res.end(JSON.stringify({ authenticated: true, scopes: actualScopes }));
    else if (req.url === '/api/auth/websocket-ticket/rpc') res.end(JSON.stringify({ ticket: 'synthetic-ticket' }));
    else if (req.url.startsWith('/api/orchestration/shell')) res.end(JSON.stringify({ threads, projects: repositories.map(canonicalKey => ({ id: 'project', archivedAt: null, repositoryIdentity: { canonicalKey } })) }));
    else { res.writeHead(404); res.end('{}'); }
  });
  const ws = new WebSocketServer({ noServer: true });
  server.on('upgrade', (req, socket, head) => {
    if (!req.url.includes('wsTicket=synthetic-ticket') || !req.url.includes('orchestrationProtocol=2')) { socket.destroy(); return; }
    ws.handleUpgrade(req, socket, head, s => ws.emit('connection', s));
  });
  ws.on('connection', socket => socket.on('message', data => {
    const request = JSON.parse(String(data));
    const config = { environment: { environmentId }, hostname: 'test', providers: [{ instanceId: 'claudeAgent', enabled: true, installed: true, status: 'ready', auth: { status: 'authenticated' }, driver: 'claudeAgent', models: [{ slug: 'opus', aliases: ['opus-alias'] }], usageLimits: { windows: [{ id: 'five_hour', label: 'Session', usedPercent: 42, resetsAt: '2030-01-01T00:00:00.000Z' }] } }], settings: { projectSettingsOverrides: {} } };
    const value = request.tag === 'server.getConfig' ? config : { sampledAt: Date.now(), cpuUtilization: .1, cpuCount: 8, availableMemoryBytes: 50, totalMemoryBytes: 100 };
    socket.send(JSON.stringify({ _tag: 'Exit', requestId: request.id, exit: failConfig && request.tag === 'server.getConfig' ? { _tag: 'Failure' } : { _tag: 'Success', value } }));
  }));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const origin = 'http://127.0.0.1:' + server.address().port;
  const sessionFile = join(root, 'session.json');
  await writeFile(sessionFile, JSON.stringify({ token: 'synthetic-token', scopes: ['orchestration:read'], expiresAt: new Date(Date.now() + 60000).toISOString() }), { mode: 0o600 });
  await mkdir(join(root, 'userdata'));
  await writeFile(join(root, 'userdata/server-runtime.json'), JSON.stringify({ origin, serverVersion: 'test' }));
  const prefsPath = join(root, 'preferences.json');
  await writeFile(prefsPath, JSON.stringify({ loadBalancingEnabled: true, loadBalancingWeights: { local: 50 } }));
  const configPath = join(root, 'config.json');
  await writeFile(configPath, JSON.stringify({ preferencesFile: prefsPath, localEnvironmentId: 'local', hosts: [{ environmentId: 'local', label: 'test', sessionFile, baseDir: root }] }));
  t.after(async () => { for (const s of ws.clients) s.terminate(); ws.close(); await new Promise(resolve => server.close(resolve)); await rm(root, { recursive: true, force: true }); });
  return { root, prefsPath, configPath, sessionFile, origin };
}
