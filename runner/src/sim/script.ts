// Scripted agent for simulation: the outcome of a dev turn is a pure function of the run brief.
// A `neon-sim: <directive>` line in the synthetic issue body selects the behaviour. The in-process
// worker and the scripted Codex App Server in the worker image share this function, so a scenario
// behaves the same in `npm test` and on the VM.

export interface ScriptedTurn {
  outcome: 'candidate' | 'needs_input' | 'blocked';
  message: string;
  hypotheses?: { choice: string; reason: string; alternatives: string[] }[];
  /** Files to write in the checkout, by repository path. */
  files: Record<string, string>;
}

interface Brief {
  issue?: { title?: unknown; body?: unknown };
  answers?: { answer?: unknown }[];
}

export const statusPath = 'docs/neon-poc/status.md';
export const statusQuestion = 'Should the fictional account status read "Ready" or "Available"?';
/** Synthetic sentinels: shaped like real credentials, valid nowhere. */
export const leakedSecrets = 'NEON_SENTINEL_AGENT_OUTPUT ghp_' + 'Z9'.repeat(18) + ' sk-proj-' + 'q7'.repeat(12) + ' ops@example.org';
const leakedQuestion = 'Ready or Available? Context: ' + leakedSecrets;

function brief(prompt: string): Brief {
  const last = prompt.trimEnd().split('\n').at(-1) ?? '';
  try {
    const value: unknown = JSON.parse(last);
    return value !== null && typeof value === 'object' ? value as Brief : {};
  } catch {
    return {};
  }
}

function statusFile(status: string): string {
  return '# Fictional account status\n\nStatus: ' + status + '\n';
}

export function scriptedTurn(prompt: string): ScriptedTurn {
  const { issue, answers = [] } = brief(prompt);
  const body = typeof issue?.body === 'string' ? issue.body : '';
  const directive = /^neon-sim: *([a-z-]+) *$/m.exec(body)?.[1] ?? 'candidate';
  const answer = answers.map((item) => String(item.answer ?? '')).join(' ');
  const chosen = /\b(Ready|Available)\b/.exec(answer)?.[1] ?? 'Ready';
  switch (directive) {
    case 'question':
      if (!answers.length) return { outcome: 'needs_input', message: statusQuestion, files: {} };
      return { outcome: 'candidate', message: 'Status set to ' + chosen + ' as answered.', files: { [statusPath]: statusFile(chosen) } };
    case 'red':
      // An invalid status value fails the recette verifier on every attempt.
      return { outcome: 'candidate', message: 'Status updated.', files: { [statusPath]: statusFile('Broken') } };
    case 'outside':
      return {
        outcome: 'candidate', message: 'Status updated and CI added.',
        files: { [statusPath]: statusFile(chosen), '.github/workflows/neon.yml': 'on: push\n' },
      };
    case 'assume':
      return {
        outcome: 'candidate', message: 'Status set to Ready.', files: { [statusPath]: statusFile('Ready') },
        hypotheses: [{ choice: 'Wrote the status as a sentence under a level-one heading.', reason: 'The issue names the value, not the layout.',
          alternatives: ['A table row', 'A front-matter field'] }],
      };
    case 'leak':
      // A hijacked or careless agent echoes credentials and private data; none may leave the controller.
      if (!answers.length) {
        return { outcome: 'needs_input', message: leakedQuestion, files: {} };
      }
      return { outcome: 'candidate', message: 'Status set to ' + chosen + '. ' + leakedSecrets, files: { [statusPath]: statusFile(chosen) } };
    case 'blocked':
      return { outcome: 'blocked', message: 'The scripted agent cannot proceed.', files: {} };
    default:
      return { outcome: 'candidate', message: 'Status set to ' + chosen + '.', files: { [statusPath]: statusFile(chosen) } };
  }
}
