export const MARKER = '<c4f-update-check>';

/**
 * Slash-free key shared by the native instruction entry and hidden step
 * reminder metadata. Matches OpenCode's InstructionEntry.Key pattern.
 */
export const ADVISORY_KEY = 'c4f.update-check';

function pending(state) {
  return (state?.repos ?? []).filter((repo) => repo.state === 'behind' || repo.state === 'not-installed');
}

function newChangesOf(repo) {
  if (!Array.isArray(repo?.newChanges)) return [];
  return [...new Set(repo.newChanges.filter((path) => typeof path === 'string' && path.trim() !== ''))].sort();
}

function describe(repo) {
  const label = repo.label ?? repo.name;
  if (repo.state === 'not-installed') return `${label}: not installed — \`install\` clones it`;
  const ref = repo.upstream ?? `origin/${repo.branch ?? 'master'}`;
  const offline = repo.offline ? ' (offline, last known)' : '';
  return `${label}: ${repo.behind} commit(s) behind ${ref}${offline}`;
}

/**
 * Identity of the advisory. It changes only when a repo starts or stops needing
 * action, its behind count changes, or its pending agent changelog files
 * change, so a session is told once per state.
 */
export function advisorySignature(state) {
  return pending(state)
    .map((repo) => {
      const base = `${repo.name}:${repo.state}:${repo.behind ?? 0}`;
      const changes = newChangesOf(repo);
      return changes.length > 0 ? `${base}:${changes.join(',')}` : base;
    })
    .join('|');
}

/**
 * Advisory block for every delivery channel: the hidden step reminder, the
 * instruction entry, or the legacy prompt fallback. No timestamp is included,
 * so a refresh with the same counts produces an identical block.
 */
export function buildInstruction(state) {
  const repos = pending(state);
  if (repos.length === 0) return undefined;

  return [
    MARKER,
    'C4F configuration is out of date:',
    ...repos.flatMap((repo) => {
      const changes = newChangesOf(repo);
      const lines = [`- ${describe(repo)}`];
      if (changes.length > 0) {
        lines.push(`  New agent changelog files: ${changes.join(', ')}`);
      }
      return lines;
    }),
    'Tell the user once, in their language, and offer to update. Do not run git or edit files yourself.',
    'If the user approves, load the `c4f-update` skill with the skill tool, then run `install` (both repos unless they choose one).',
    'After the approved update succeeds, read the listed agent changelog files (paths are relative to each repo root) instead of the human changelog. Execute their step-by-step tasks, including any breaking or multi-step follow-ups, instead of stopping at `install`.',
    'If the user declines, do not mention it again for the rest of the session.',
    '</c4f-update-check>',
  ].join('\n');
}
