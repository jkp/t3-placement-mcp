import { execFile } from 'node:child_process';
import { defaultCoordBin } from './snooze-keeper.mjs';

/** Runs `coord fleet report <args>`, killed after `timeoutMs`; rejects with coord's stderr. */
export function runCoordFleetReport(args, { coordBin = defaultCoordBin(), timeoutMs = 10_000 } = {}) {
  return new Promise((resolve, reject) => {
    execFile(coordBin, ['fleet', 'report', ...args], { timeout: timeoutMs, killSignal: 'SIGKILL' }, (error, _stdout, stderr) => {
      if (error) reject(Object.assign(error, { stderr: String(stderr ?? '').trim() }));
      else resolve();
    });
  });
}

/**
 * Flags worktree provisioning failures in `coord status --fleet` as `failed.checkout:<owner/repo>` on the host's
 * coord name, and clears them with a fixed `--applied ...=ok` once a newer worktree provisions there. Reports each
 * change once per process (`marks`); a failed coord call is logged and retried on the next collection.
 * Never throws, so callers need not await it.
 */
export function createProvisioningReporter({ run = runCoordFleetReport, log = message => console.error(`t3-placement: ${message}`) } = {}) {
  const marks = new Map();
  let warnedNoHostFlag = false;
  return async function report(snapshot) {
    // coord names a host by its short hostname, which is what T3 reports as its hostname.
    const host = String(snapshot.label ?? '').split('.')[0];
    if (!host) return;
    await Promise.all((snapshot.projects ?? []).map(async project => {
      const repo = String(project.repository ?? '').split('/').slice(1).join('/');
      if (!repo) return;
      const id = `${host} ${repo}`;
      const previous = marks.get(id);
      // The failed thread can leave T3's thread list; the remembered failure still lets a later worktree clear it.
      const { failedAt, threadId } = project.provisionFailedAt
        ? { failedAt: project.provisionFailedAt, threadId: project.provisionFailedThreadId }
        : previous ?? {};
      if (!failedAt) return;
      const name = `checkout:${repo}`;
      const mark = project.provisionedAt > failedAt
        ? ['--applied', `${name}=ok`]
        : ['--failed', `${name}=${`${new Date(failedAt).toISOString()} ${threadId ?? ''}`.trim().slice(0, 128)}`];
      if (previous?.mark === mark.join(' ')) return;
      marks.set(id, { failedAt, threadId, mark: mark.join(' ') });
      try {
        await run(['--host', host, ...mark]);
      } catch (error) {
        if (marks.get(id)?.mark === mark.join(' ')) previous ? marks.set(id, previous) : marks.delete(id);
        if (/unexpected argument '--host'/.test(error.stderr ?? '')) {
          if (!warnedNoHostFlag) log('coord lacks `fleet report --host` (needs jkp/coord#128); not flagging worktree provisioning failures');
          warnedNoHostFlag = true;
        } else {
          log(`coord fleet report --host ${host} ${mark.join(' ')} failed: ${error.stderr || error.message}`);
        }
      }
    }));
  };
}
