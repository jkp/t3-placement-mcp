# T3 placement MCP

A local stdio or loopback Streamable HTTP MCP server returning a `delegate_task` / `sub_coordinator` target recommendation.
It reads T3's saved client weights on every call, caches slow-changing T3 project/provider eligibility (never stale resource readings), scores hosts from live `nicely` CPU/RAM/PSI/queue telemetry (`GET /v1/status`) minus decaying cross-process pending CPU/MB reservations (falling back to fresh T3 host resources when `nicely` is not configured), and never launches agents, changes preferences, or edits checkouts.

## Tools

- `choose_delegate_environment` — returns `selected`, `disabled`, or `unavailable` (with `retryAfterSeconds` when capacity-blocked). Optional inputs: `senderEnvironmentId` (for calling a shared placement server from another host), `workload` (`build` | `light`), `hostAffinity` (`any` | `local`), `dispatchMode` (`delegate_task` | `sub_coordinator`), `reserve` (`boolean`; existing reservations are still read even when `false`).
- `confirm_delegate_placement` — binds a launched `threadId` to a `reservationId` so the pending CPU/MB estimate auto-releases as soon as `nicely` reports that `threadId` in `active_threads`.
- `release_delegate_placement` — releases a pending reservation early if a planned launch is aborted.

## Run

Requires Node 25 locally, Node 22+ on SSH destinations, and a running T3 server on each host. `mise install`, `npm ci`, then `mise run test` prepare this checkout.

### Stdio mode (single-host)

`node /absolute/path/to/t3-placement-mcp/src/server.mjs`

Use a stable absolute Node path in MCP registration. Do not use `npm start` as the MCP command: npm's banner would contaminate stdout.

### Streamable HTTP mode (one instance per host, recommended)

`node /absolute/path/to/t3-placement-mcp/src/http-server.mjs`

Runs ONE shared placement process on a loopback address (`T3_PLACEMENT_HTTP_HOST=127.0.0.1`, `T3_PLACEMENT_HTTP_PORT=9449`, refusing non-loopback binds) exposing `GET /healthz` and `/mcp`. Front it tailnet-only via `tailscale serve`:

```fish
tailscale serve --bg --https=9449 http://127.0.0.1:9449
```

On Linux it accepts connections only from processes running as its own user, so other accounts on a shared host can't drive placements with your T3 read sessions: it looks up each loopback connection's owner in `/proc/net/tcp` and drops the rest before reading a request, root included (so `tailscale serve` can't front it there). macOS has no such check; the cockpit is single-user.

Set `T3_PLACEMENT_ALLOWED_HOSTS=laptop.example.ts.net` so `Host` header DNS-rebinding checks permit the tailnet hostname.

Run an instance on every always-on worker and on the cockpit, and register each host's T3 `t3-placement` MCP server against its own loopback `http://127.0.0.1:9449/mcp`. Each instance reads every host it can reach, so placement has no single point of failure; no `tailscale serve` is needed when every host calls its own instance. Each instance keeps its own config, sessions and `reservations.json`: a host picked by two instances at once is queued by `nicely`. Workers run it as a user systemd unit with linger, the Mac as a pitchfork job (both from the dotfiles).

## Configuration

`T3_PLACEMENT_CONFIG` selects the adapter configuration, defaulting to `~/.config/t3-placement-mcp/config.json`:

```json
{
  "preferencesFile": "/Users/example/.t3/userdata/client-settings.json",
  "localEnvironmentId": "local-environment-id",
  "reservationsFile": "/Users/example/.local/state/t3-placement-mcp/reservations.json",
  "eligibilityCacheTtlMs": 60000,
  "workloadEstimates": {
    "build": { "cpus": 2.5, "memMb": 3072, "ttlMs": 900000 },
    "light": { "cpus": 0.5, "memMb": 512, "ttlMs": 300000 }
  },
  "hosts": [
    {
      "environmentId": "local-environment-id",
      "label": "laptop",
      "baseDir": "/Users/example/.t3",
      "sessionFile": "/Users/example/.local/state/t3-placement-mcp/session.json",
      "nicelyStatusUrl": "http://127.0.0.1:9448/v1/status"
    },
    {
      "environmentId": "remote-environment-id",
      "label": "desktop",
      "t3Origin": "https://desktop.example.ts.net:9443",
      "sessionFile": "/Users/example/.local/state/t3-placement-mcp/desktop-session.json",
      "nicelyStatusUrl": "https://desktop.example.ts.net:9448/v1/status"
    }
  ]
}
```

- **`reachableFrom`** lists the sender environment IDs with a T3 link to that host. A sender outside the list never gets the host as a target (it is always reachable from itself). Omit it when every sender can reach the host. The cockpit's own entry sets it to the cockpit alone, because workers never link to it.
- **`loadBalancing`** (`{ "enabled": true, "weights": { "<environmentId>": 0-100 } }`) replaces `preferencesFile` on a headless worker, which has no desktop `client-settings.json`. `preferencesFile` wins when both are set.

### Transport & `nicely` requirements

- **`nicelyStatusUrl`** requires `nicely` with `--status-http 127.0.0.1:9448` (`GET /v1/status`). Because `nicely` enforces loopback-only binds, expose remote hosts tailnet-only via `tailscale serve --bg --https=9448 http://127.0.0.1:9448`. Only `https:` or loopback `http:` URLs are accepted.
- **`t3Origin`** connects directly to a remote T3 server over tailnet HTTPS (no SSH required; only `https:` or loopback `http:` origins are accepted). Alternatively, omit `t3Origin` and set `"ssh": "desktop.home"` + `"baseDir"` to read over noninteractive SSH.
- **`reservationsFile`** defaults to `reservations.json` beside the config file whenever any host sets `nicelyStatusUrl` (set `"reservationsFile": null` to disable). Writes use `0600` permissions, atomic renames, and a cross-process lockfile (`<reservationsFile>.lock`) so multiple stdio or HTTP processes never drop concurrent updates.
- Host addresses are operator-configured; callers cannot supply shell commands, addresses, filesystem paths or credential values. Host identities must match configuration.

## Authorize a host

Create a dedicated, single-scope `orchestration:read` T3 session through T3's CLI and store it with mode `0600` owned by the running user:

```fish
mkdir -p ~/.local/state/t3-placement-mcp
umask 077
t3 auth session issue --scope orchestration:read --ttl 30d --label t3-placement-mcp --json > ~/.local/state/t3-placement-mcp/session.json
```

When using direct `t3Origin` HTTPS from another machine, issue a separate, dedicated revocable session labeled for that caller (e.g. `--label t3-placement-mcp-from-laptop`) rather than copying another host's existing session file, and store it locally with mode `0600`. Never commit a session file or paste it into a prompt or transcript. Only the sole `orchestration:read` scope is accepted; renew through the CLI before expiry and revoke with `t3 auth session revoke` when retiring a host.

## Register a node

After the link script has linked a new worker, add it to the cockpit's `~/.config/t3-placement-mcp/fleet.json` and run `npm run register-node` on the cockpit (`-- --dry-run` shows the plan first):

```json
{
  "nodes": [
    { "label": "laptop", "environmentId": "laptop-env", "cockpit": true, "localNicelyStatusUrl": "http://127.0.0.1:9448/v1/status" },
    { "label": "desktop", "environmentId": "desktop-env", "ssh": "desktop", "t3Origin": "https://desktop.example.ts.net:9443",
      "nicelyStatusUrl": "https://desktop.example.ts.net:9448/v1/status", "localNicelyStatusUrl": "http://127.0.0.1:9448/v1/status" },
    { "label": "dev-01", "environmentId": "dev-01-env", "ssh": "me@dev-01.example.ts.net", "t3": "/opt/t3/bin/t3", "t3Origin": "https://dev-01.example.ts.net:3801" }
  ]
}
```

Over SSH it brings every instance's config and sessions into line. The cockpit reads every node, and each worker reads every worker:

- For each host an instance reads, it issues a dedicated `orchestration:read` session on that host, labelled `t3-placement-mcp-from-<reader>`, and stores it on the reader with mode `0600`. The token is never printed or put in argv.
- It creates or updates the host entries in each config, and keeps other settings and any hosts the fleet doesn't name.
- It copies the cockpit's load-balancing weights into each worker config.

Rerunning it is safe: it only reissues missing or invalid sessions and those within 7 days of expiry, so run it again to renew. A worker without `nicelyStatusUrl` is scored degraded from T3 host resources.

## Use from a coordinator

Call `choose_delegate_environment` immediately before a new delegation:

```json
{
  "repository": "github.com/supertest-ai/supertest",
  "providerInstanceId": "antigravity",
  "model": "gemini-4-neon",
  "isolation": "worktree",
  "dispatchMode": "sub_coordinator",
  "senderEnvironmentId": "56ac6c85-85b3-4661-9e35-07754e0867c7"
}
```

- Only `status: "selected"` supplies a `target`. Preserve the requested isolation and apply normal delegation authority and provider checks.
- `disabled`, `unavailable` (respect `retryAfterSeconds` when capacity-blocked), or an MCP error means defer or surface the reason; never silently fall back locally.
- After launching, call `confirm_delegate_placement(reservationId, threadId)` so the pending CPU/MB estimate auto-releases once `nicely` sees the thread in `active_threads`. Call `release_delegate_placement(reservationId)` if a planned launch is aborted.
- When `dispatchVia: "sub_coordinator"`, route the portable inline brief via `t3_thread_send` to a snoozed `sub:<initiative>/<host-label>` worker-pool sub-coordinator on the target host rather than calling cross-host `delegate_task(isolation: "worktree")`.

## Boundaries

- Soft dispatch reservations are advisory capacity estimates (default `build`: `2.5 CPU / 3072 MB / 15m`; `light`: `0.5 CPU / 512 MB / 5m`, tunable in `config.json`), not a hard kernel quota. `nicely` remains the authoritative machine resource governor.
- CPU headroom caps free CPUs at `min(cpus_pool - cpus_used, cpus_nominal - cores_busy)` and gates on `psi_cpu_pct`, `mem_backstop`, macOS `mem_pressure`, Linux `psi N%`, and `queue_oldest_age_s`.
- Remote `isolation: "worktree"` via `delegate_task` requires the **sending** T3 server to advertise `environment.capabilities.remoteDelegatedWorktrees: true`. Use `dispatchMode: "sub_coordinator"` with a snoozed remote worker-pool sub-coordinator on stock T3 builds.
- Host metadata collection reads T3's shell snapshot and provider configuration, but only project identity, provider eligibility and host resource data leave the collector. Credentials and conversation content are not returned or logged.

## Source and verification

`vendor/load-balancing.ts` is unmodified T3 source under the accompanying MIT license, from `packages/client-runtime/src/load-balancing.ts`, upstream revision `2d558c4dad93f59cd03b5c3c9b3372555a503c84`.
