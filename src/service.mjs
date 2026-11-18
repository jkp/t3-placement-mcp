import { readFile } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { homedir } from 'node:os';
import { join } from 'node:path';
import * as z from 'zod/v4';
import { collectLocal } from './collector.mjs';
import { choosePlacement } from './placement.mjs';

export const inputSchema = z.object({
  repository: z.string().min(1).describe('Exact T3 repository canonical key, e.g. github.com/supertest-ai/supertest'),
  providerInstanceId: z.string().min(1), model: z.string().min(1),
  isolation: z.enum(['shared', 'worktree']).describe('worktree requires the sending T3 server to advertise remote isolated delegation; shared uses an existing checkout'),
});
const configSchema = z.object({
  preferencesFile: z.string().min(1), localEnvironmentId: z.string().min(1),
  hosts: z.array(z.object({
    environmentId: z.string().min(1), label: z.string().min(1),
    ssh: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._@-]*$/).optional(),
    sessionFile: z.string().min(1), baseDir: z.string().optional(),
  })).min(1),
});
const preferencesSchema = z.object({ loadBalancingEnabled: z.boolean(), loadBalancingWeights: z.record(z.string(), z.number().int().min(0).max(100)) });
const resourcesSchema = z.object({ sampledAt: z.number().finite(), cpuCount: z.number().positive(), cpuUtilization: z.number().min(0).max(1).nullable(), availableMemoryBytes: z.number().nonnegative(), totalMemoryBytes: z.number().positive() });

async function collectRemote(host) {
  const collector = await readFile(new URL('./collector.mjs', import.meta.url), 'utf8');
  const code = collector + '\ntry { console.log(JSON.stringify(await collectLocal(' + JSON.stringify({ baseDir: host.baseDir, sessionFile: host.sessionFile }) + '))); } catch { console.error("Remote T3 read failed; check service and read-only session"); process.exitCode = 1; }';
  return new Promise((resolve, reject) => {
    const child = execFile('ssh', ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=5', host.ssh, 'node', '--input-type=module'], { timeout: 15000, maxBuffer: 4 * 1024 * 1024 }, (error, stdout) => {
      if (error) reject(new Error('Remote host read failed; check SSH, T3 and its read-only session'));
      else { try { resolve(JSON.parse(stdout)); } catch { reject(new Error('Invalid remote T3 response')); } }
    });
    child.stdin.on('error', () => {});
    child.stdin.end(code);
  });
}

export async function choose(input, configPath = process.env.T3_PLACEMENT_CONFIG ?? join(homedir(), '.config/t3-placement-mcp/config.json')) {
  input = inputSchema.parse(input);
  const config = configSchema.parse(JSON.parse(await readFile(configPath, 'utf8')));
  const preferences = preferencesSchema.parse(JSON.parse(await readFile(config.preferencesFile, 'utf8')));
  if (!preferences.loadBalancingEnabled) return choosePlacement(input, preferences, [], config.localEnvironmentId);
  const hosts = await Promise.all(config.hosts.map(async host => {
    // The sender capability is needed even when its own weight excludes local work.
    if ((preferences.loadBalancingWeights[host.environmentId] ?? 50) === 0 && !(input.isolation === 'worktree' && host.environmentId === config.localEnvironmentId)) return { ...host, error: 'manual-only weight' };
    try {
      const snapshot = host.ssh ? await collectRemote(host) : await collectLocal(host);
      if (snapshot.environmentId !== host.environmentId) throw new Error('Host identity does not match configuration');
      resourcesSchema.parse(snapshot.resources);
      return { ...snapshot, label: host.label, receivedAt: Date.now() };
    } catch (error) {
      return { environmentId: host.environmentId, label: host.label, error: error instanceof z.ZodError ? 'Invalid T3 resource snapshot' : typeof error.code === 'string' ? 'T3 state or credential file unavailable' : error.message };
    }
  }));
  return choosePlacement(input, preferences, hosts, config.localEnvironmentId);
}
