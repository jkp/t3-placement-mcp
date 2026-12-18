#!/usr/bin/env node
// t3-pr-watch --thread <threadId> --url <pr-url> [--until checks|merged]
// Registers a T3 pull-request watch on a thread so T3 wakes it when the PR's checks pass (or it merges).
// Mints a 5-minute orchestration:read+operate session per run and revokes it before exiting.
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { parseArgs, promisify } from 'node:util';
import {
  createT3Request,
  hasExactOperateScopes,
  openRpcSocket,
  resolveT3Origin,
  rpc,
} from './t3-rpc.mjs';

const run = promisify(execFile);
const WORK_MS = 9_000;
const REVOKE_MS = 3_000; // Worst case: work, then waiting out an in-flight mint, then revoking: 15s.
const UNTIL = new Set(['checks', 'merged']);
const USAGE = 'usage: t3-pr-watch --thread <threadId> --url <pull-request-url> [--until checks|merged]';

export function parseWatchArgs(argv) {
  let values;
  try {
    ({ values } = parseArgs({
      args: argv,
      options: { thread: { type: 'string' }, url: { type: 'string' }, until: { type: 'string' } },
      strict: true,
      allowPositionals: false,
    }));
  } catch (err) {
    throw new Error(`${err.message}; ${USAGE}`);
  }
  const threadId = values.thread?.trim();
  if (!threadId || !values.url) throw new Error(USAGE);
  if (values.until !== undefined && !UNTIL.has(values.until)) {
    throw new Error(`--until must be checks or merged; ${USAGE}`);
  }
  return { threadId, pr: parsePullRequestUrl(values.url), until: values.until };
}

export function parsePullRequestUrl(raw) {
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`not a URL: ${raw}`);
  }
  const match = /^\/([^/]+)\/([^/]+)\/pull\/([1-9]\d*)\/?$/.exec(url.pathname);
  if (url.protocol !== 'https:' || !match) {
    throw new Error(`not a pull request URL (https://<host>/<owner>/<repo>/pull/<n>): ${raw}`);
  }
  const [, owner, repo, number] = match;
  return {
    host: url.hostname.toLowerCase(),
    repository: `${owner}/${repo}`,
    number: Number(number),
    url: `https://${url.host}/${owner}/${repo}/pull/${number}`,
  };
}

/** gh's statusCheckRollup mixes CheckRuns (status) and commit StatusContexts (state). */
export function hasPendingChecks(rollup) {
  return (rollup ?? []).some(check =>
    check.__typename === 'StatusContext'
      ? check.state === 'PENDING' || check.state === 'EXPECTED'
      : check.status !== 'COMPLETED',
  );
}

/**
 * The orchestration command T3's own watch_pull_request tool dispatches, minus its server-side
 * expectedEndedWatch race guard. checksPending seeds the first sync the way the tool does, so checks
 * that finish before T3's first poll still wake the thread.
 */
export function buildWatchCommand({ threadId, pr, until, checksPending, commandId = randomUUID() }) {
  return {
    type: 'thread.pull-request.watch',
    commandId,
    threadId,
    host: pr.host,
    repository: pr.repository,
    number: pr.number,
    watching: true,
    link: { url: pr.url, source: 'agent' },
    ...(until !== undefined && { until }),
    ...(checksPending !== undefined && { checksPending }),
  };
}

export function findWatch(thread, pr) {
  return (thread?.pullRequests ?? []).find(
    link =>
      link.source !== 'stack-dismissed' &&
      link.host?.toLowerCase() === pr.host &&
      link.repository?.toLowerCase() === pr.repository.toLowerCase() &&
      link.number === pr.number &&
      link.watch !== undefined,
  )?.watch;
}

async function readPullRequest(pr) {
  let stdout;
  try {
    ({ stdout } = await run('gh', ['pr', 'view', pr.url, '--json', 'state,statusCheckRollup'], {
      timeout: WORK_MS,
    }));
  } catch (err) {
    throw new Error(`gh pr view failed: ${firstLine(err.stderr) || err.message}`);
  }
  const view = JSON.parse(stdout);
  return { state: view.state, checksPending: hasPendingChecks(view.statusCheckRollup) };
}

async function mintSession(t3Bin) {
  const { stdout } = await run(
    t3Bin,
    ['auth', 'session', 'issue', '--scope', 'orchestration:read', '--scope', 'orchestration:operate',
      '--ttl', '5m', '--label', 't3-pr-watch', '--json'],
    { timeout: WORK_MS },
  );
  return JSON.parse(stdout);
}

async function revokeSession(t3Bin, sessionId) {
  await run(t3Bin, ['auth', 'session', 'revoke', sessionId], { timeout: REVOKE_MS });
}

function firstLine(text) {
  return String(text ?? '').trim().split('\n')[0];
}

async function watch({ threadId, pr, until }, { baseDir, t3Bin, sessionRef }) {
  const view = await readPullRequest(pr);
  if (view.state === 'MERGED' || view.state === 'CLOSED') {
    return `already ${view.state.toLowerCase()}, no watch needed: ${pr.url}`;
  }
  const origin = await resolveT3Origin(baseDir).catch(err => {
    throw new Error(`T3 server not found under ${baseDir} (is it running?): ${err.message}`);
  });
  sessionRef.minting = mintSession(t3Bin);
  const session = await sessionRef.minting.catch(err => {
    throw new Error(`t3 auth session issue failed: ${firstLine(err.stderr) || err.message}`);
  });
  if (!hasExactOperateScopes(session.scopes) || typeof session.token !== 'string') {
    throw new Error('t3 auth session issue returned an unexpected session');
  }
  const request = createT3Request(origin, session.token, WORK_MS);
  const socket = await openRpcSocket(origin, request, WORK_MS);
  try {
    await rpc(
      socket,
      '0',
      'orchestration.dispatchCommand',
      buildWatchCommand({ threadId, pr, until, checksPending: view.checksPending }),
      WORK_MS,
    );
  } finally {
    socket.close();
  }
  // The decider silently ignores some commands (e.g. a hidden link), so confirm the watch landed.
  const bounded = await request(`/api/orchestration/threads/${encodeURIComponent(threadId)}/bounded`);
  const started = findWatch(bounded.projection?.thread, pr);
  if (!started) throw new Error(`T3 accepted the command but thread ${threadId} shows no watch on ${pr.url}`);
  return `watching ${pr.url} on ${threadId} until ${until ?? 'checks'} (started ${started.startedAt})`;
}

export async function main(argv, {
  baseDir = process.env.T3CODE_HOME?.trim() || join(homedir(), '.t3'),
  t3Bin = process.env.T3_BIN?.trim() || 't3',
} = {}) {
  const args = parseWatchArgs(argv);
  const sessionRef = { minting: null };
  let timer;
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`timed out after ${WORK_MS / 1000}s`)), WORK_MS);
  });
  try {
    return await Promise.race([watch(args, { baseDir, t3Bin, sessionRef }), deadline]);
  } finally {
    clearTimeout(timer);
    if (sessionRef.minting) {
      // A mint still in flight at the deadline may land later: wait briefly so it gets revoked too.
      const session = await Promise.race([
        sessionRef.minting.catch(() => null),
        new Promise(resolve => setTimeout(resolve, REVOKE_MS, null)),
      ]);
      if (session?.sessionId) {
        await revokeSession(t3Bin, session.sessionId).catch(err => {
          console.error(`warning: could not revoke T3 session ${session.sessionId} (expires in 5m): ${firstLine(err.stderr) || err.message}`);
        });
      }
    }
  }
}

if (import.meta.main) {
  main(process.argv.slice(2)).then(
    message => {
      console.log(message);
      process.exit(0);
    },
    err => {
      console.error(`t3-pr-watch: ${firstLine(err?.message ?? String(err))}`);
      process.exit(1);
    },
  );
}
