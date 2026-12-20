# T3 placement MCP

A local stdio or loopback Streamable HTTP MCP server returning a `delegate_task` target recommendation.
It reads T3's saved client weights on every call, caches slow-changing T3 project/provider eligibility (never stale resource readings), scores hosts from live `nicely` CPU/RAM/PSI/queue telemetry (`GET /v1/status`) minus decaying cross-process pending CPU/MB reservations (falling back to fresh T3 host resources when `nicely` is not configured), and never launches agents, changes preferences, or edits checkouts.

## Tools

- `choose_delegate_environment` — returns `selected`, `disabled`, or `unavailable` (with `retryAfterSeconds` when capacity-blocked). Choose what to launch with exactly one of `providerInstanceId` + `model` (a one-rung ladder), `role` (a named ladder, below) or `ladder` (explicit rungs); `exclude` and `excludeFamilies` narrow a ladder. Optional inputs: `allowClone` (`boolean`, default `true`; see below), `senderEnvironmentId` (for calling a shared placement server from another host), `workload` (`build` | `light`), `hostAffinity` (`any` | `local`), `reserve` (`boolean`; existing reservations are still read even when `false`), and deprecated `dispatchMode` (accepted and ignored).
- `confirm_delegate_placement` — binds a launched `threadId` to a `reservationId` so the pending CPU/MB estimate auto-releases as soon as `nicely` reports that `threadId` in `active_threads`.
- `release_delegate_placement` — releases a pending reservation early if a planned launch is aborted.
- `report_delegate_launch_failure` — records that a launch on `providerInstanceId` + `model` failed or never left `starting` (`reason`, optional `environmentId` to cool it down on one host only, optional `until` ISO timestamp; default one hour). `choose_delegate_environment` then skips that rung with reason `launch cooldown until ...: <reason>`, so the next call (or the next rung of a ladder) is placed elsewhere. Cooldowns live in `cooldowns.json` beside the reservations file (or beside the config when reservations are disabled; override with `cooldownsFile`), written atomically with `0600` permissions, and expired entries are pruned on the next write. Reads take no lock and write nothing; an unreadable file is logged and ignored so cooldowns never take placement down. `until` is capped at seven days ahead.

A host without the repository registered (a cold host) can take an `isolation: "worktree"` delegation: placement makes setting the repository up there part of the launch rather than a reason to skip an idle host. Cold hosts compete on load exactly like hosts that have the repository; the clone is a one-time cost. A host with exactly one project for the repository is always used as is, never cloned again. Shared work and `hostAffinity: "local"` use an existing checkout, so they still need a registered project (`repository not registered`), and more than one matching project is `ambiguous project matches`. With no project, the host-level provider `enabled` flag decides (project overrides have nothing to apply to). A caller that cannot clone passes `allowClone: false`, which makes cold hosts ineligible (`repository not registered`) so `target.projectId` is always set. Every candidate carries `needsClone`; `singleHostRepo` counts only hosts with the repository registered. A host whose cached project list lacks the repository is read again from T3 on every call, so a repository registered a moment ago is found and not cloned twice.

When T3 fails to prepare a worktree on a host (its thread ends with `workspace_preparation_failed`, e.g. the checkout cannot `git fetch origin`), that host is skipped for `isolation: "worktree"` work on that repository with reason `worktree provisioning failed at ...; retry after ...`, for one hour after the newest such failure (`scoringConfig.provisionFailureCooldownMs`). No call is needed: placement reads it from the T3 thread list it already fetches. Shared work, other repositories and other hosts are unaffected; after the window the host is tried again, and a further failure starts a new window.

Placement also flags the failure where it is seen: on the first collection that sees a new one it runs `coord fleet report --host <host> --failed checkout:<owner/repo>=<failure time> <thread id>`, so `coord status --fleet` lists it (and exits 1) under the host's coord name (its short hostname, as T3 reports it). Once a worktree created after the failure appears on that host and repository, it runs `--applied checkout:<owner/repo>=ok` to clear it. Each change is reported once per placement process, with a 10s time limit and without delaying placement; a failed coord call is logged to stderr and retried on the next collection. This needs a coord with `fleet report --host` (jkp/coord#128) on the placement host; an older coord logs one line and nothing is flagged.

A provider whose T3 `usageLimits` window is at 100% until a future `resetsAt` (account-wide, or scoped to the requested model) makes its host ineligible with reason `quota exhausted until <resetsAt>`: T3 parks delegated launches against an exhausted account until it resets, so they would sit in `starting`. It is the same test T3 applies, read from each host's own `server.getConfig`.

## Ladders

A ladder is an ordered list of rungs, `provider:model[:effort]` (the syntax of review-workflow's model ladders; `provider` is the T3 provider instance id, e.g. `claudeAgent`, `codex`, `antigravity`). `choose_delegate_environment` tries the rungs in order and returns the first one with an eligible host that has capacity, so a provider that is out of quota, unavailable or full falls through to the next rung instead of leaving a delegate stuck in `starting`.

- `role` names a ladder. `builder` and `reviewer` are built in (Claude, Codex and Antigravity in different orders); a `ladders` entry in the config replaces a built-in of the same name wholesale and may add new roles:

  ```json
  "ladders": {
    "builder": ["codex:gpt-6.3-astra:high", "claudeAgent:claude-opus-5-5:high", "antigravity:gemini-4-neon:high"],
    "light": ["claudeAgent:claude-sonnet-5-5"]
  }
  ```

- `ladder` passes rungs in the call instead. `exclude` lists rungs to skip (matched on provider and model), e.g. one that just failed to launch. `excludeFamilies` skips whole families, e.g. the builder's family when choosing a reviewer; `claude` and `claudeAgent` are the same family.
- A selected result's `target` carries the rung's `effort` when it has one, plus `rung` and `skipped`: every rung passed over, with the reason (`excluded by caller`, `quota exhausted until ...`, per-host eligibility reasons, `capacityBlocked` when only capacity was missing). Launch exactly the returned `(environmentId, providerInstanceId, model, effort)`.
- When no rung is usable the result is `unavailable` with `skipped` for every rung (and `retryAfterSeconds` if any rung was only capacity-blocked). Defer; do not substitute a model yourself.
- Callers that pass `providerInstanceId` and `model` get the same behaviour as before: a one-rung ladder.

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
- **`cloneRoot`** (top level, or per host entry) is the directory a cold host clones into, default `~/Development`; the clone goes to `<cloneRoot>/<repository name>`. Set it per host when home directories differ.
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
  "senderEnvironmentId": "56ac6c85-85b3-4661-9e35-07754e0867c7"
}
```

- Only `status: "selected"` supplies a `target`. Preserve the requested isolation and apply normal delegation authority and provider checks.
- `needsClone: false` means `target.projectId` is the host's registered project: delegate to it. `needsClone: true` means the host has no project for the repository yet and `target.projectId` is `null`. On `target.environmentId`:
  1. Run `t3_project_clone` (`repository`, `remoteUrl`, `destinationPath` from `clone`; T3 expands `~` against that host's home). If `clone.destinationPath` already holds a checkout of the repository (cloned earlier but never registered), skip this step and reuse it; `destinationPath` is the same on every placement for that host and repository, so an earlier clone is always found there.
  2. Run `t3_project_create` (`title: clone.title`, `workspaceRoot: clone.destinationPath`) once. If T3 says the folder is already registered (another delegation set it up first), use that project instead: `t3_project_list` on the host lists it.
  3. Run `delegate_task` with the new project's id. Later placements find that host warm and return its `projectId`.

  ```json
  "target": { "environmentId": "dev-01-env", "projectId": null, "providerInstanceId": "claudeAgent", "model": "claude-opus-5-5" },
  "needsClone": true,
  "clone": { "repository": "github.com/supertest-ai/supertest", "remoteUrl": "https://github.com/supertest-ai/supertest.git", "destinationPath": "~/Development/supertest", "title": "supertest" }
  ```

- `disabled`, `unavailable` (respect `retryAfterSeconds` when capacity-blocked), or an MCP error means defer or surface the reason; never silently fall back locally.
- After launching, call `confirm_delegate_placement(reservationId, threadId)` so the pending CPU/MB estimate auto-releases once `nicely` sees the thread in `active_threads`. Call `release_delegate_placement(reservationId)` if a planned launch is aborted.

## Watch a pull request from a script

`t3-pr-watch` registers a T3 pull-request watch on a thread, so T3 wakes that thread when the PR's required checks pass (or, with `--until merged`, when it merges). It exists for callers such as coord that can't reach T3's MCP `watch_pull_request` tool.

```fish
t3-pr-watch --thread <threadId> --url https://github.com/<owner>/<repo>/pull/<n> [--until checks|merged]
```

- Exit `0` with one stdout line when the watch is registered (confirmed by reading the thread back), or when `gh pr view` says the PR is already merged or closed (no watch is made; the line says which).
- Exit `1` with one `t3-pr-watch: <reason>` stderr line otherwise: bad arguments, `gh` failure, T3 not running, session or protocol errors, or T3 refusing the thread (unknown, subagent, settled or archived). It gives up after about 15 seconds.
- Run it on the host that owns the thread: a watch only works on the thread's own T3 server, found through `$T3CODE_HOME/userdata/server-runtime.json` (default `~/.t3`). It needs `t3` (or `$T3_BIN`) and an authenticated `gh` on `PATH`.
- It needs no stored token. Each run mints a 5-minute session scoped to exactly `orchestration:read` + `orchestration:operate` with `t3 auth session issue --label t3-pr-watch`, and revokes it with `t3 auth session revoke` before exiting. Being the Unix user that owns the T3 data directory is the credential.
- Unlike the MCP tool, it does not guard against a concurrent unwatch of the same PR.

To put it on `PATH`, install a wrapper that runs the checkout's file under the checkout's mise Node (it uses only Node built-ins, so `npm ci` is not needed for it):

```bash
printf '#!/bin/sh\nexec mise x -C "%s" -- node "%s/src/t3-pr-watch.mjs" "$@"\n' "$checkout" "$checkout" > ~/.local/bin/t3-pr-watch
chmod +x ~/.local/bin/t3-pr-watch
```

## Boundaries

- Soft dispatch reservations are advisory capacity estimates (default `build`: `2.5 CPU / 3072 MB / 15m`; `light`: `0.5 CPU / 512 MB / 5m`, tunable in `config.json`), not a hard kernel quota. `nicely` remains the authoritative machine resource governor.
- CPU headroom caps free CPUs at `min(cpus_pool - cpus_used, cpus_nominal - cores_busy)` and gates on `psi_cpu_pct`, `mem_backstop`, macOS `mem_pressure`, Linux `psi N%`, and `queue_oldest_age_s`.
- Remote `isolation: "worktree"` is delegated natively by T3; `dispatchVia` is always `delegate_task`, and `dispatchMode` is accepted and ignored for older callers.
- Host metadata collection reads T3's shell snapshot and provider configuration, but only project identity, provider eligibility and host resource data leave the collector. Credentials and conversation content are not returned or logged.

## Source and verification

`vendor/load-balancing.ts` is unmodified T3 source under the accompanying MIT license, from `packages/client-runtime/src/load-balancing.ts`, upstream revision `2d558c4dad93f59cd03b5c3c9b3372555a503c84`.
