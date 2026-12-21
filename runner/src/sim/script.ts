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

// Read-only roles (M2). The behaviour comes from a `neon-sim:` line in the steering issue; issue numbers
// come from the snapshot in the brief, so a scripted plan references what the controller gave it.

interface RoleBrief {
  role?: unknown;
  steering?: { body?: unknown };
  answers?: { answer?: unknown }[];
  issues?: { number?: unknown; title?: unknown }[];
  feedback?: unknown;
}

interface ScriptedStory {
  key: string;
  title: string;
  summary: string;
  criteria: string[];
  deps: string[];
  refs: string[];
  reuse: number;
  update: boolean;
  size: 'S' | 'M' | 'L';
  introduces: ('dependency' | 'service' | 'contract')[];
}

function story(index: number, title: string, deps: string[], refs: string[], extra: Partial<ScriptedStory> = {}): ScriptedStory {
  return {
    key: 'US' + index, title, summary: title + '.', criteria: [title + ' as the specification describes.'], deps, refs,
    reuse: 0, update: false, size: 'S', introduces: [], ...extra,
  };
}

function directives(brief: RoleBrief): Set<string> {
  const body = typeof brief.steering?.body === 'string' ? brief.steering.body : '';
  return new Set([...body.matchAll(/^neon-sim: *([a-z-]+) *$/gm)].map((match) => match[1]!));
}

function plan(brief: RoleBrief, script: Set<string>): ScriptedStory[] {
  if (script.has('flood')) {
    return Array.from({ length: 1000 }, (_, index) => story(index + 1, 'Statistic ' + (index + 1), [], ['docs/spec.md']));
  }
  if (script.has('backlog')) {
    // Pantry: the first listed story issue is valid and reused, the second is vague and updated, one is new.
    const existing = (brief.issues ?? []).map((issue) => Number(issue.number)).filter((number) => Number.isSafeInteger(number) && number > 0);
    return [
      story(1, 'Store an expiry date per item', [], ['docs/spec.md#expiry'], { reuse: existing[0] ?? 0 }),
      story(2, 'List items expiring within a week', ['US1'], ['docs/spec.md#alerts'], { reuse: existing[1] ?? 0, update: true }),
      story(3, 'Print an alert line per expiring item', ['US2'], ['docs/spec.md#alerts']),
    ];
  }
  const stories = [
    story(1, 'Count books read per year', [], ['docs/spec.md#statistics', 'src/shelf.ts']),
    story(2, 'Average pages per book', ['US1'], ['docs/spec.md#statistics']),
    story(3, 'Show the statistics with shelf stats', ['US1', 'US2'], ['docs/spec.md#commands']),
  ];
  if (script.has('bad-ref')) stories[1]!.refs = ['docs/missing.md'];
  if (script.has('cycle')) stories[0]!.deps = ['US3'];
  if (script.has('overbuilt') && !brief.feedback) {
    stories[2] = story(3, 'Plugin system for statistics', ['US1', 'US2'], ['docs/spec.md#statistics'], { introduces: ['dependency', 'service'], size: 'L' });
  }
  return stories;
}

/** Structured output of a scripted read-only role, or undefined when the brief names no such role. */
export function scriptedRole(prompt: string): Record<string, unknown> | undefined {
  const value = brief(prompt) as RoleBrief;
  const script = directives(value);
  const answered = (value.answers ?? []).length > 0;
  switch (value.role) {
    case 'triage': {
      if (script.has('question') && !answered) {
        return { route: 'needs_input', reason: 'The request leaves the scope open.', refs: [], question: 'Should the statistics cover the current year only?' };
      }
      const route = script.has('fix') ? 'fix' : script.has('story') ? 'story' : 'prepare-backlog';
      return { route, reason: 'Scripted triage.', refs: ['docs/spec.md'], question: '' };
    }
    case 'planner':
      if (script.has('planner-blocked')) return { outcome: 'blocked', message: 'The scripted planner cannot plan.', stories: [], justification: '' };
      return { outcome: 'plan', message: 'Scripted plan.', stories: plan(value, script), justification: 'One story per statistic, then the command.' };
    case 'proportionality':
      if (script.has('overbuilt') && !value.feedback) {
        return { verdict: 'simplify', criterion: 'No new dependency or service for a solo CLI.', alternative: 'Compute the statistics in src/shelf.ts.', reason: 'A plugin system is not needed.' };
      }
      return { verdict: 'pass', criterion: 'Scope matches the request.', alternative: '', reason: 'Scripted review.' };
    default:
      return undefined;
  }
}
