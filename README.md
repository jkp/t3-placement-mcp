# T3 placement MCP

A local stdio MCP server returning a `delegate_task` / `sub_coordinator` target recommendation.
It reads T3's saved client weights on every call, caches slow-changing T3 project/provider eligibility
(supporting direct tailnet HTTPS origins with no SSH dependency), scores hosts from live `nicely`
CPU/RAM/queue telemetry (`GET /v1/status`) minus decaying pending CPU/MB reservations (falling back
to T3's `chooseLoadBalancedEnvironment` when `nicely` is not configured), and never launches agents,
changes preferences, or edits checkouts.

## Tools

- `choose_delegate_environment` — returns `selected`, `disabled`, or `unavailable` (with `retryAfterSeconds` when capacity-blocked). Optional inputs: `workload` (`build` | `light`), `hostAffinity` (`any` | `local`), `dispatchMode` (`delegate_task` | `sub_coordinator`), `reserve` (`boolean`).
- `confirm_delegate_placement` — binds a launched `threadId` to a `reservationId` so the pending CPU/MB estimate auto-releases as soon as `nicely` reports that `threadId` in `active_threads`.
- `release_delegate_placement` — releases a pending reservation early if a planned launch is aborted.

## Run

Requires Node 25 locally, Node 22+ on SSH destinations, and a running T3 server on
each host. `mise install`, `npm ci`, then `mise run test` prepare this checkout.

The server command is `node /absolute/path/to/t3-placement-mcp/src/server.mjs`.
Use a stable absolute Node path in MCP registration. Do not use `npm start` as the
MCP command: npm's banner would contaminate stdout.

`T3_PLACEMENT_CONFIG` selects the adapter configuration, defaulting to
`~/.config/t3-placement-mcp/config.json`:

```json
{
  "preferencesFile": "/Users/example/.t3/userdata/client-settings.json",
  "localEnvironmentId": "local-environment-id",
  "hosts": [
    {
      "environmentId": "local-environment-id",
      "label": "laptop",
      "baseDir": "/Users/example/.t3",
      "sessionFile": "/Users/example/.local/state/t3-placement-mcp/session.json"
    },
    {
      "environmentId": "remote-environment-id",
      "label": "desktop",
      "ssh": "desktop.home",
      "baseDir": "/home/example/.t3",
      "sessionFile": "/home/example/.local/state/t3-placement-mcp/session.json"
    }
  ]
}
```

Host addresses are operator-configured SSH aliases; callers cannot supply shell
commands, addresses, filesystem paths or credential values. Remote collection runs
the same dependency-free collector over SSH stdin and talks only to T3's loopback
HTTP/WebSocket interfaces. No adapter package is installed remotely. Host identities
must match configuration. The configured host list is the eligible pool; it does not
automatically add machines from the desktop client's encrypted connection catalogue.

## Authorize a host

On each host, create a dedicated T3 session through its supported CLI. Store the JSON
in that host's `sessionFile`, owned by its user with mode 0600. Fish example:

```fish
mkdir -p ~/.local/state/t3-placement-mcp
umask 077
t3 auth session issue --scope orchestration:read --ttl 30d --label t3-placement-mcp --json > ~/.local/state/t3-placement-mcp/session.json
```

Adjust `t3` to the actual CLI path if necessary. The file contains a credential:
never commit, copy between machines, or include it in a prompt. Only the sole
`orchestration:read` scope is accepted. Queries do not mint or revoke credentials;
creating sessions repeatedly caused database contention during live qualification.
Renew through the same CLI before expiry; there is no implicit renewal or scope
escalation. To uninstall, revoke each file's `sessionId` with `t3 auth session revoke`
and remove its credential file and MCP registration.

## Use from a coordinator

Call `choose_delegate_environment` immediately before a new delegation:

```json
{
  "repository": "github.com/supertest-ai/supertest",
  "providerInstanceId": "claudeAgent",
  "model": "claude-opus-5-5",
  "isolation": "shared"
}
```

Only `status: "selected"` supplies a `target` for `delegate_task`. Preserve the
requested isolation and apply the normal delegation authority and provider checks.
`disabled`, `unavailable` or an MCP error means defer or surface the reason;
never silently fall back locally. Reports explain each host's exclusion.

Weights use T3's default of 50 when absent, and 0 means manual-only. Candidate
eligibility additionally requires exactly one active registered project matching
the canonical repository key, the requested enabled/installed provider, and an
advertised model or alias. Unknown models and ambiguous projects are rejected.
Saved settings and weights are reread each call; no app restart or copied weight
configuration is needed. Remote hosts must already be linked in the coordinator's
T3 environment for the returned `environmentId` to work in `delegate_task`.

## Boundaries

- This is an advisory snapshot, not a scheduler or capacity reservation. Concurrent
  calls can choose the same machine. Keep the coordinator's WIP ceiling and stagger
  launch decisions; the result is not a global admission-control guarantee.
- Remote `isolation: "worktree"` requires the **sending** T3 server to advertise
  `environment.capabilities.remoteDelegatedWorktrees: true`. Stock Nightly
  `0.1.11-nightly.20261117.4825` does not; the qualified local patch does. The
  destination must already contain the parent's exact commit. A missing commit
  fails the launch; uncommitted parent edits are not transferred.
- `shared` uses the existing checkout. Use it only when that access is acceptable;
  reviews that change branches, dependencies or test artifacts can need worktrees.
- This adapter uses T3 HTTP/RPC internals. The checked build is
  `0.1.11-nightly.20261117.4825`. Requalify after T3 upgrades. An unavailable host,
  malformed response, expired credential or unsupported API excludes that host.
- Remote collection needs working noninteractive SSH. A locked 1Password SSH
  agent can make a read time out; the host is excluded until access recovers.
- Host metadata collection includes T3's shell snapshot and provider configuration,
  but only project identity, provider eligibility and host resource data leave the
  collector. Credentials and conversation content are not returned or logged.

## Source and verification

`vendor/load-balancing.ts` is unmodified T3 source under the accompanying MIT
license, from `packages/client-runtime/src/load-balancing.ts`, upstream revision
`2d558c4dad93f59cd03b5c3c9b3372555a503c84`:
https://github.com/pingdotgg/t3code/blob/2d558c4dad93f59cd03b5c3c9b3372555a503c84/packages/client-runtime/src/load-balancing.ts

Qualification compared its output with the compiled selector extracted from the
installed application across 420 CPU, memory, weight and freshness combinations.
Unit tests cover placement and exclusion; integration tests use a synthetic T3
HTTP/WebSocket server; an MCP client exercises the actual stdio server process and
verifies that a preference change takes effect without restarting it. Live reads
on the laptop and Orchestra additionally proved the API and credential paths.
No delegated agent was launched during qualification.

## Qualified remote-worktree candidate

The T3 patch is on `feat/remote-delegate-isolation` in
`/Users/example/Development/opensource/t3code-worktrees/remote-delegate-isolation`,
based on the installed Nightly source `cd9c39fe3c25` and adapted from
[glouno's patch](https://github.com/glouno/t3code/commit/0ef1c6d31e3e0864556d7b76663ad536305f443a).
The adapter enables remote builders only after observing the capability from the
coordinator's own server. A destination's capability alone is insufficient.

The candidate app is in `.local/T3 Code (Remote Worktrees).app`. It reuses the
installed Nightly desktop and client assets, replaces its server bundle, and is
locally signed. The installed app is unchanged. Switching requires restarting
T3; no running coordinator has been switched. Vendor signing and passkey
entitlements are not retained in this local candidate; desktop sign-in and
passkey flows have not been qualified. An app update can remove the local patch.

[Qualification evidence](docs/remote-worktree-qualification.md) records the live
two-host check and its limits.
