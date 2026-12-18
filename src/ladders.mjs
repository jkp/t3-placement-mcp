import * as z from 'zod/v4';

// A rung is `provider:model[:effort]` (review-workflow's syntax; provider is a T3 provider instance id).
const RUNG = /^([^:\s]+):([^:\s]+)(?::([^:\s]+))?$/;

export const rungSchema = z.string().regex(RUNG, 'expected provider:model[:effort]');

// Used for any role the config's `ladders` does not define; a configured role replaces its default wholesale.
export const DEFAULT_LADDERS = {
  builder: ['codex:gpt-6.3-astra:high', 'claudeAgent:claude-opus-5-5:high', 'antigravity:gemini-4-neon:high'],
  reviewer: ['claudeAgent:claude-opus-5-5:high', 'codex:gpt-6.3-astra:xhigh', 'antigravity:gemini-4-neon:high'],
};

export function parseRung(text) {
  const m = RUNG.exec(text);
  if (!m) throw new Error(`Invalid rung "${text}": expected provider:model[:effort]`);
  return { providerInstanceId: m[1], model: m[2], effort: m[3], text };
}

// "claudeAgent" and "claude" name the same family, so a caller can say either.
export const familyOf = providerInstanceId => providerInstanceId.toLowerCase().replace(/agent$/, '');

export function resolveRungs(input, ladders) {
  let texts;
  if (input.ladder) texts = input.ladder;
  else if (input.role) {
    texts = ladders[input.role];
    if (!texts) throw new Error(`Unknown ladder role "${input.role}"`);
  } else texts = [`${input.providerInstanceId}:${input.model}`];

  const excluded = new Set((input.exclude ?? []).map(parseRung).map(r => `${r.providerInstanceId}:${r.model}`));
  const families = new Set((input.excludeFamilies ?? []).map(familyOf));
  const rungs = [];
  const skipped = [];
  for (const rung of texts.map(parseRung)) {
    if (excluded.has(`${rung.providerInstanceId}:${rung.model}`)) skipped.push({ rung: rung.text, reason: 'excluded by caller' });
    else if (families.has(familyOf(rung.providerInstanceId))) skipped.push({ rung: rung.text, reason: `family ${familyOf(rung.providerInstanceId)} excluded by caller` });
    else rungs.push(rung);
  }
  return { rungs, skipped };
}
