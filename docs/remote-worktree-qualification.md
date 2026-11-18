# Remote-worktree qualification

Qualified on Wednesday (11/18), 2026, using two disposable T3 homes and Git fixture
repositories on tkol and Orchestra. No live T3 database was opened for writing;
the existing frontend coordinator was not messaged or redirected.

- Sender source: installed Nightly commit `cd9c39fe3c25ad71657cc0b8631b6de76775261e`,
  with the remote-delegation patch adapted from glouno commit
  `0ef1c6d31e3e0864556d7b76663ad536305f443a`.
- Receiver: Orchestra's existing `0.1.11-nightly.20261117.4825` executable, started
  against a new disposable home, reachable on its Tailscale address.
- Agent: deterministic, free ACP fixture. It writes one file, reports its working
  directory and Git HEAD, or holds its turn until cancelled. No paid model calls.
- Transport: real thread-scoped MCP `delegate_task` through T3's authenticated
  environment link, remote thread launch and normal completion follower.

## Observed results

1. Worktree delegation succeeded. The child ran in a new worktree on Orchestra,
   at parent HEAD `5db7dd7c74b4da4cc3a98bf2568142632651d7f2`, and wrote `isolated.txt`
   there. Its completion and reported checkout arrived in the parent's task record.
2. Dirty files in both root checkouts were preserved. The parent root had no
   `isolated.txt`. The destination root retained its distinct dirty contents.
3. A second child received a different worktree. `task_cancel` returned
   `cancel_requested`; a subsequent remote thread read confirmed `interrupted`,
   no active run and a completed cancellation timestamp.
4. The original regression tests failed on the stock sender's explicit refusal.
   With the patch, both affected suites passed all 113 tests. The required
   changed-file check subsequently passed 115 tests, formatting, lint, knip,
   GraphQL generation and affected typechecks before adding capability discovery.
5. Placement tests cover unit selection, authenticated HTTP/WebSocket collection
   and actual MCP stdio calls. Remote worktree selection requires the sender's
   capability, including when its own placement weight is zero. All 13 placement
   tests pass. The additional 13 environment tests and server/contracts
   typechecks pass after capability discovery is added.
6. The separate candidate app passes signature verification, its packaged CLI
   runs, and its backend starts on the disposable home and advertises
   `remoteDelegatedWorktrees: true`. The installed app archive hash is unchanged.
7. The final live placement retry correctly returned unavailable when the SSH
   read from Orchestra failed; it did not fall back to the overloaded laptop.
   Remote eligibility after capability discovery is proved by the MCP fixture
   test, not claimed as a successful final live placement call.

## Limits

This proves the remote worktree/lifecycle path using a deterministic ACP fixture,
not paid Claude or Codex turns, desktop sign-in, passkeys or recovery from an
actual network outage. The SSH collector requires an authorized SSH connection;
1Password signing can wait for approval when locked. Retry/replay and missing-base behavior are covered by
service tests. The destination needs the exact parent commit; this patch does
not transfer commits or dirty changes. Placement is advisory, without a global
capacity reservation. The running production coordinator has not adopted the
patched sender.
