import { createServer } from 'node:http';
import { WebSocketServer } from 'ws';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export async function fixture(t, { failConfig = false } = {}) {
  const root = await mkdtemp(join(tmpdir(), 't3-placement-'));
  const cli = join(root, 't3'); const audit = join(root, 'audit');
  await writeFile(cli, `#!${process.execPath}\nimport fs from 'node:fs';\nconst args=process.argv.slice(2);fs.appendFileSync(${JSON.stringify(audit)},JSON.stringify(args)+'\\n');if(args[2]==='issue')console.log(JSON.stringify({sessionId:'synthetic-session',token:'synthetic-token'}));\n`, { mode: 0o700 });
  // .mjs is needed because the temporary CLI has no package.json.
  await writeFile(join(root, 'package.json'), '{"type":"module"}');
  const server = createServer((req, res) => {
    if (req.headers.authorization !== 'Bearer synthetic-token') { res.writeHead(401); res.end(); return; }
    res.setHeader('content-type', 'application/json');
    if (req.url === '/api/auth/websocket-ticket/rpc') res.end(JSON.stringify({ ticket: 'synthetic-ticket' }));
    else if (req.url.startsWith('/api/orchestration/shell')) res.end(JSON.stringify({ projects: [{ id: 'project', archivedAt: null, repositoryIdentity: { canonicalKey: 'github.com/example/app' } }] }));
    else { res.writeHead(404); res.end('{}'); }
  });
  const ws = new WebSocketServer({ noServer: true });
  server.on('upgrade', (req, socket, head) => {
    if (!req.url.includes('wsTicket=synthetic-ticket') || !req.url.includes('orchestrationProtocol=2')) { socket.destroy(); return; }
    ws.handleUpgrade(req, socket, head, s => ws.emit('connection', s));
  });
  ws.on('connection', socket => socket.on('message', data => {
    const request = JSON.parse(String(data));
    const config = { environment: { environmentId: 'local' }, hostname: 'test', providers: [{ instanceId: 'claudeAgent', enabled: true, installed: true, status: 'ready', auth: { status: 'authenticated' }, models: [{ id: 'opus' }] }], settings: { projectSettingsOverrides: {} } };
    const value = request.tag === 'server.getConfig' ? config : { sampledAt: Date.now(), cpuUtilization: .1, cpuCount: 8, availableMemoryBytes: 50, totalMemoryBytes: 100 };
    socket.send(JSON.stringify({ _tag: 'Exit', requestId: request.id, exit: failConfig && request.tag === 'server.getConfig' ? { _tag: 'Failure' } : { _tag: 'Success', value } }));
  }));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const origin = 'http://127.0.0.1:' + server.address().port;
  await mkdir(join(root, 'userdata'));
  await writeFile(join(root, 'userdata/server-runtime.json'), JSON.stringify({ origin, serverVersion: 'test' }));
  const prefsPath = join(root, 'preferences.json');
  await writeFile(prefsPath, JSON.stringify({ loadBalancingEnabled: true, loadBalancingWeights: { local: 50 } }));
  const configPath = join(root, 'config.json');
  await writeFile(configPath, JSON.stringify({ preferencesFile: prefsPath, localEnvironmentId: 'local', hosts: [{ environmentId: 'local', label: 'test', cli, baseDir: root }] }));
  t.after(async () => { for (const s of ws.clients) s.terminate(); ws.close(); await new Promise(resolve => server.close(resolve)); await rm(root, { recursive: true, force: true }); });
  return { root, cli, audit, prefsPath, configPath, calls: async () => (await readFile(audit, 'utf8')).trim().split('\n').map(JSON.parse) };
}
