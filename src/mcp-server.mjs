import { McpServer } from '@modelcontextprotocol/server';
import { choose, confirmPlacement, releasePlacement, reportLaunchFailure, launchFailureInputSchema, inputSchema, confirmInputSchema, releaseInputSchema } from './service.mjs';

export function createPlacementServer({ configPath } = {}) {
  const server = new McpServer({ name: 't3-placement', version: '0.2.0' });

  server.registerTool('choose_delegate_environment', {
    description: 'Recommend a delegate target using saved T3 client weights, registered project/provider eligibility, live nicely CPU/RAM/queue telemetry (when configured) with decaying pending CPU/MB reservations, or fresh T3 CPU/memory samples. Never launches agents or changes preferences. Use target only when status is selected; unavailable means defer. A worktree may be placed on a host without the repository registered (allowClone: false opts out): then target.projectId is null and needsClone is true, so first run t3_project_clone (clone.remoteUrl, clone.repository into clone.destinationPath; skip it if a checkout of the repository is already there) and t3_project_create (title clone.title, workspaceRoot clone.destinationPath) once on target.environmentId, then delegate_task with the new projectId.',
    inputSchema,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  }, async input => {
    try {
      const result = await choose(input, configPath);
      return { content: [{ type: 'text', text: JSON.stringify(result) }], structuredContent: result };
    } catch (error) {
      const detail = error?.message?.includes('preferences file not found') ? ` (${error.message})` : '';
      return {
        isError: true,
        content: [{ type: 'text', text: `Placement failed: check adapter configuration, saved T3 preferences and read-only session files.${detail}` }],
      };
    }
  });

  server.registerTool('confirm_delegate_placement', {
    description: 'Attach the launched T3 threadId to a pending CPU/MB reservation so it auto-releases once nicely observes that thread running or queued.',
    inputSchema: confirmInputSchema,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, async input => {
    try {
      const result = await confirmPlacement(input, configPath);
      return { content: [{ type: 'text', text: JSON.stringify(result) }], structuredContent: result };
    } catch {
      return { isError: true, content: [{ type: 'text', text: 'Reservation confirm failed: check adapter configuration.' }] };
    }
  });

  server.registerTool('release_delegate_placement', {
    description: 'Release a pending CPU/MB reservation early if a planned delegation was aborted before launch.',
    inputSchema: releaseInputSchema,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, async input => {
    try {
      const result = await releasePlacement(input, configPath);
      return { content: [{ type: 'text', text: JSON.stringify(result) }], structuredContent: result };
    } catch {
      return { isError: true, content: [{ type: 'text', text: 'Reservation release failed: check adapter configuration.' }] };
    }
  });

  server.registerTool('report_delegate_launch_failure', {
    description: 'Record that a delegate launch on a provider and model failed or never started (e.g. stuck in starting, usage_limit), so choose_delegate_environment skips that rung until the cooldown expires (default one hour). Then call choose_delegate_environment again.',
    inputSchema: launchFailureInputSchema,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  }, async input => {
    try {
      const result = await reportLaunchFailure(input, configPath);
      return { content: [{ type: 'text', text: JSON.stringify(result) }], structuredContent: result };
    } catch (error) {
      const detail = error?.message === 'until must be a future timestamp' ? ` (${error.message})` : '';
      return { isError: true, content: [{ type: 'text', text: `Launch failure report failed: check adapter configuration.${detail}` }] };
    }
  });

  return server;
}
