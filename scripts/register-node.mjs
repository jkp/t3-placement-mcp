#!/usr/bin/env node
// Reconcile every placement instance in the fleet: each instance gets a dedicated
// orchestration:read session for every host it reads, and a host entry for it.
// Run on the cockpit after the public link script has linked a new worker:
//   node scripts/register-node.mjs [--fleet <fleet.json>] [--dry-run]
// Session tokens travel target stdout -> this process -> reader stdin; they are never
// printed, logged or passed as command-line arguments.
import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import * as z from 'zod/v4';

const SESSION_TTL = '30d';
const safe = /^[A-Za-z0-9/][A-Za-z0-9._@/-]*$/;

const fleetSchema = z.object({
  nodes: z.array(z.object({
    label: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/),
    environmentId: z.string().regex(safe),
    cockpit: z.boolean().optional(),
    ssh: z.string().regex(safe).optional(),
    t3: z.string().regex(safe).optional(),
    t3Origin: z.string().url().optional(),
    nicelyStatusUrl: z.string().url().optional(),
    localNicelyStatusUrl: z.string().url().optional(),
  })).min(1),
}).superRefine((fleet, ctx) => {
  const cockpits = fleet.nodes.filter(n => n.cockpit);
  if (cockpits.length !== 1 || cockpits[0].ssh) ctx.addIssue({ code: 'custom', message: 'Exactly one cockpit, without ssh: the machine this runs on' });
  for (const n of fleet.nodes) {
    if (!n.cockpit && (!n.ssh || !n.t3Origin)) ctx.addIssue({ code: 'custom', message: `${n.label}: a worker needs ssh and t3Origin` });
  }
});

// Workers never link to the cockpit, so only the cockpit reads (and may target) itself.
export const readableBy = (reader, nodes) => nodes.filter(n => reader.cockpit || !n.cockpit);

export const sessionName = (reader, target) => reader === target ? 'session.json' : `${target.label}-session.json`;

export function desiredHost(reader, target, stateDir) {
  const entry = { environmentId: target.environmentId, label: target.label, sessionFile: join(stateDir, sessionName(reader, target)) };
  if (reader === target) {
    if (target.localNicelyStatusUrl) entry.nicelyStatusUrl = target.localNicelyStatusUrl;
    if (target.cockpit) entry.reachableFrom = [target.environmentId];
  } else {
    entry.t3Origin = target.t3Origin;
    if (target.nicelyStatusUrl) entry.nicelyStatusUrl = target.nicelyStatusUrl;
  }
  return entry;
}

// Keeps the reader's other settings and any hosts the fleet does not name.
export function mergeConfig(existing, reader, nodes, home, weights) {
  const stateDir = join(home, '.local/state/t3-placement-mcp');
  if (existing && existing.localEnvironmentId !== reader.environmentId) {
    throw new Error(`${reader.label}: config localEnvironmentId does not match the fleet`);
  }
  const config = structuredClone(existing ?? {
    localEnvironmentId: reader.environmentId,
    reservationsFile: join(stateDir, 'reservations.json'),
    decisionsLogFile: join(stateDir, 'decisions.jsonl'),
    hosts: [],
  });
  if (!config.preferencesFile) config.loadBalancing = { enabled: weights.enabled, weights: weights.weights };
  const desired = new Map(readableBy(reader, nodes).map(t => [t.environmentId, desiredHost(reader, t, stateDir)]));
  config.hosts = (config.hosts ?? []).map(h => desired.get(h.environmentId) ?? h);
  for (const [id, h] of desired) if (!config.hosts.some(x => x.environmentId === id)) config.hosts.push(h);
  return config;
}

function run(node, command, args, stdin) {
  const [file, argv] = node.ssh
    ? ['ssh', ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10', node.ssh, [command, ...args].join(' ')]]
    : [command, args];
  return new Promise((resolve, reject) => {
    const child = execFile(file, argv, { timeout: 60_000, maxBuffer: 1024 * 1024 }, (error, stdout) => {
      // Never put stdout in an error: it may hold a token.
      if (error) reject(new Error(`${node.label}: ${command} ${args[0] ?? ''} failed (exit ${error.code ?? error.signal})`));
      else resolve(stdout);
    });
    child.stdin.on('error', () => {});
    child.stdin.end(stdin ?? '');
  });
}

// Runs on the reader. Its input rides in the program on stdin, never in argv.
// Renew under 7 days left; an unreadable expiry counts as expiring, never as fresh.
export function sessionState(session, now) {
  const ok = session?.scopes?.length === 1 && session.scopes[0] === 'orchestration:read'
    && typeof session.token === 'string' && session.token;
  if (!ok) return 'invalid';
  return Date.parse(session.expiresAt) - now >= 7 * 24 * 3600_000 ? 'valid' : 'expiring';
}

const agent = input => `
${sessionState}
import { readFile, writeFile, rename, mkdir, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, dirname } from 'node:path';
const input = ${JSON.stringify(input)};
const home = homedir();
const stateDir = join(home, '.local/state/t3-placement-mcp');
const configPath = join(home, '.config/t3-placement-mcp/config.json');
const put = async (path, text) => {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  await writeFile(path + '.tmp', text, { mode: 0o600 });
  await rename(path + '.tmp', path);
};
if (input.mode === 'inspect') {
  const sessions = {};
  for (const name of input.names) {
    try {
      const path = join(stateDir, name);
      const s = await stat(path);
      const session = JSON.parse(await readFile(path, 'utf8'));
      sessions[name] = (s.mode & 0o077) === 0 && s.uid === process.getuid() ? sessionState(session, Date.now()) : 'invalid';
    } catch { sessions[name] = 'missing'; }
  }
  let config = null;
  try { config = JSON.parse(await readFile(configPath, 'utf8')); } catch (e) { if (e.code !== 'ENOENT') throw e; }
  console.log(JSON.stringify({ home, config, sessions }));
} else {
  for (const [name, session] of Object.entries(input.sessions)) await put(join(stateDir, name), JSON.stringify(session) + '\\n');
  if (input.config) await put(configPath, JSON.stringify(input.config, null, 2) + '\\n');
  console.log('{}');
}
`;

// Workers may have no global node; mise is on every node's PATH.
const onReader = async (reader, input) => JSON.parse(await run(reader, 'mise', ['x', 'node@25', '--', 'node', '--input-type=module'], agent(input)));

async function issue(target, reader) {
  const stdout = await run(target, target.t3 ?? 't3', ['auth', 'session', 'issue', '--scope', 'orchestration:read',
    '--ttl', SESSION_TTL, '--label', `t3-placement-mcp-from-${reader.label}`, '--json']);
  let session;
  try { session = JSON.parse(stdout); } catch { throw new Error(`${target.label}: t3 printed no session JSON`); }
  if (session.scopes?.length !== 1 || session.scopes[0] !== 'orchestration:read' || typeof session.token !== 'string' || !(Date.parse(session.expiresAt) > Date.now())) {
    throw new Error(`${target.label}: issued session is not a valid orchestration:read session`);
  }
  return session;
}

async function main() {
  const { values } = parseArgs({ options: {
    fleet: { type: 'string', default: join(homedir(), '.config/t3-placement-mcp/fleet.json') },
    'dry-run': { type: 'boolean', default: false },
  } });
  const { nodes } = fleetSchema.parse(JSON.parse(await readFile(values.fleet, 'utf8')));
  const cockpit = nodes.find(n => n.cockpit);
  const cockpitConfig = (await onReader(cockpit, { mode: 'inspect', names: [] })).config;
  if (!cockpitConfig?.preferencesFile) throw new Error('The cockpit config needs preferencesFile: workers copy its load-balancing weights');
  const prefs = JSON.parse(await readFile(cockpitConfig.preferencesFile, 'utf8'));
  const weights = { enabled: prefs.loadBalancingEnabled === true, weights: prefs.loadBalancingWeights ?? {} };

  for (const reader of nodes) {
    try {
      await reconcile(reader, nodes, weights, values['dry-run']);
    } catch (error) {
      // One unreachable reader must not stop the others; rerun once it is back.
      console.error(`${reader.label}: ${error.message}`);
      process.exitCode = 1;
    }
  }
}

async function reconcile(reader, nodes, weights, dryRun) {
  const targets = readableBy(reader, nodes);
  const state = await onReader(reader, { mode: 'inspect', names: targets.map(t => sessionName(reader, t)) });
  const config = mergeConfig(state.config, reader, nodes, state.home, weights);
  const configChanged = JSON.stringify(config) !== JSON.stringify(state.config);
  const stale = targets.filter(t => state.sessions[sessionName(reader, t)] !== 'valid');
  const plan = [...stale.map(t => `session for ${t.label} (${state.sessions[sessionName(reader, t)]})`), ...(configChanged ? ['config'] : [])];
  console.log(`${reader.label}: ${plan.length ? (dryRun ? 'would update ' : 'updating ') + plan.join(', ') : 'up to date'}`);
  if (dryRun || !plan.length) return;
  const sessions = {};
  for (const t of stale) sessions[sessionName(reader, t)] = await issue(t, reader);
  await onReader(reader, { mode: 'apply', sessions, config: configChanged ? config : null });
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => {
    console.error(error instanceof z.ZodError ? `Invalid fleet file: ${z.prettifyError(error)}` : error.message);
    process.exitCode = 1;
  });
}
