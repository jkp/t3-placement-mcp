# Remote-worktree qualification

Qualified on Wednesday, December 16, 2026 (`12/16/2026`). A stock T3 build delegated an isolated worktree to a remote host; the probe passed.

- T3 version on both hosts: `0.1.17-nightly.20261215.6288` (stock build, no patched sender and no capability flag).
- Hosts: tkol (macOS arm64, environment `ee87f1cb-3f98-485e-bc5a-545e132dece0`) and orchestra (Linux x64, environment `56ac6c85-85b3-4661-9e35-07754e0867c7`).

## Attempt 1 (refused on a precondition)

- At about 15:49 GMT, from a thread in the `t3-placement-mcp` project on tkol to orchestra: `delegate_task(isolation: "worktree", target: {environmentId: "56ac6c85-85b3-4661-9e35-07754e0867c7", providerInstanceId: "antigravity", model: "gemini-4-neon"})`.
- T3 refused before creating a child with `invalid_request`: `"No project there has this repository (github.com/jkp/t3-placement-mcp). Pass target.projectId; t3_project_list with this environmentId lists them. To bring the repository there, use t3_project_clone and then t3_project_create with this environmentId."`
- Cause: orchestra has no T3 project registered for `github.com/jkp/t3-placement-mcp`. This is a project-registration precondition, not a refusal of remote worktree delegation.

## Attempt 2 (passed)

- Same call shape, from thread `mcp:005ca411-22fb-4cb2-bac3-24f70b33891e` on tkol in the `coord` project (`github.com/jkp/coord`, registered as a T3 project on both hosts): `delegate_task(isolation: "worktree", mode: "async", target: {environmentId: "56ac6c85-85b3-4661-9e35-07754e0867c7", providerInstanceId: "antigravity", model: "gemini-4-neon"})`.
- T3 accepted the call and returned `status: running` with `remoteChild: {environmentId: "56ac6c85-85b3-4661-9e35-07754e0867c7", threadId: "mcp:launch:ee3197ffdebde06f00805a2c7ca2d022531a3d866b6c3ee0695157d8a9c17eab", label: "orchestra"}`.
- Child on orchestra, project `mcp:577cb376-297e-47e4-baeb-1fb0e9047243`: created 15:51:02 GMT, completed and settled 15:51:14 GMT (orchestra's clock).
- Child output:
  - `hostname`: `orchestra`
  - `pwd`: `/home/jkp/.t3/worktrees/coord/t3-e4484d7e-a736da17fbcdc201`
  - `git rev-parse HEAD`: `35fb51cedee2e0af7caf2b0fe3f13e676280045f` (`origin/main` of `jkp/coord`), branch `t3/e4484d7e`
- Lineage, read on orchestra with `t3 thread show --json`: `delegatedFrom: {environmentId: "ee87f1cb-…", threadId: "mcp:005ca411-…"}`, `createdBy: "agent"`, `creationSource: "mcp"`, `parentThreadId: null`. The child carried `delegatedFrom`.
- Hand-back: the result arrived in the parent thread as a completed delegated task, with no relay. The child was settled 12 seconds after creation and not archived.

## Limits

- One probe, one host pair, and a trivial read-only task (it printed its hostname, working directory and Git HEAD). It does not exercise a long-running build, cancellation, or recovery from a network outage.
- The repository must be registered as a T3 project on the target host; otherwise T3 refuses at launch, as attempt 1 shows. Since this qualification, `choose_delegate_environment` may still pick a host without the project for a worktree. Its result then has `needsClone: true` and the steps to clone and register the repository first (see the README); `allowClone: false` rules such hosts out. Shared or local work never goes to a host without the project (`repository not registered`).
- Attempt 2 was run in a different repository (`github.com/jkp/coord`) from this one, because `github.com/jkp/t3-placement-mcp` is not registered on orchestra.
- Placement is advisory.
