import * as z from 'zod/v4';

export const nicelyStatusSchema = z.object({
  schema_version: z.number().int().positive().optional(),
  host: z.string().min(1).optional(),
  ts_ms: z.number().finite(),
  cpus_nominal: z.number().positive(),
  cpus_pool: z.number().nonnegative(),
  cpus_used: z.number().nonnegative(),
  cores_busy: z.number().nonnegative().nullable().optional(),
  mem_budget_mb: z.number().nonnegative(),
  mem_reserved_mb: z.number().nonnegative(),
  mem_avail_mb: z.number().nonnegative(),
  mem_pressure: z.string().nullable().optional(),
  mem_backstop: z.boolean(),
  running: z.number().int().nonnegative(),
  queued: z.number().int().nonnegative(),
  queue_oldest_age_s: z.number().nonnegative().default(0),
  load1: z.number().nonnegative().nullable().optional(),
  psi_cpu_pct: z.number().nonnegative().nullable().optional(),
  active_threads: z.array(z.string()).default([]),
});

export function validateNicelyUrl(rawUrl) {
  const url = new URL(rawUrl);
  const isLoopback = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
  if (url.protocol === 'https:') return url;
  if (url.protocol === 'http:' && isLoopback) return url;
  throw new Error('nicelyStatusUrl must use https: or a loopback http: origin');
}

export async function fetchNicelyStatus(rawUrl, { timeoutMs = 2000 } = {}) {
  const url = validateNicelyUrl(rawUrl);
  const response = await fetch(url, {
    method: 'GET',
    headers: { accept: 'application/json' },
    signal: AbortSignal.timeout(timeoutMs),
    redirect: 'error',
  });
  if (!response.ok) throw new Error('Nicely status failed: HTTP ' + response.status);
  const json = await response.json();
  return nicelyStatusSchema.parse(json);
}
