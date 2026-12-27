// What the agents of a pass say for themselves in the comment that ends it. Marcel (the controller) writes the
// comment; each agent is quoted under its own name, from the output it returned, redacted and defused.
import { line } from './lot.js';
import type { IntakeOutput, LookOutput, PlannerOutput, ProportionalityOutput, QaOutput, ResearchOutput, SpecOutput, TriageOutput } from './outputs.js';
import { sourceLink } from './research.js';

const maxFindings = 10;
const maxLine = 600;

export interface Voice {
  persona: string;
  role: string;
  /** Output schema of the role, with its content; absent when the agent returned nothing usable. */
  schema?: string;
  content?: unknown;
}

/** The findings of a quality review, one per line of its notes. */
export function findings(notes: string): string[] {
  return notes.split('\n').map((item) => item.replace(/^\s*[-*]\s+/, '').trim()).filter(Boolean);
}

/** What an agent says, or a fact with the page it comes from. */
type Said = string | { text: string; url: string };

/** The first line of what an agent says, then its findings; undefined when its words are the comment itself. */
function speech({ schema, content }: Voice): [string, ...Said[]] | undefined {
  switch (schema) {
    case undefined:
      return ['no usable answer.'];
    case 'triage@1': {
      const { route, reason } = content as TriageOutput;
      return route === 'needs_input' ? undefined : ['route `' + route + '`. ' + reason];
    }
    case 'research@1': {
      const { answers } = content as ResearchOutput;
      return ['looked this up on the web:', ...answers.flatMap(({ question, facts, missing }): Said[] => [
        ...facts, ...(missing ? [facts.length ? 'to be careful with: ' + missing : 'not found: ' + question + ' ' + missing] : [])])];
    }
    case 'planner@1': {
      const { outcome, justification } = content as PlannerOutput;
      return outcome === 'plan' ? [justification] : undefined;
    }
    case 'proportionality@1': {
      const { verdict, reason } = content as ProportionalityOutput;
      return [verdict + '. ' + reason];
    }
    case 'qa@1': {
      // A review recorded before the field existed has no `manual`.
      const { verdict, notes, manual = [] } = content as QaOutput;
      const found = findings(notes);
      const more = found.length - maxFindings;
      return [verdict + (found.length || manual.length ? ':' : '.'), ...found.slice(0, maxFindings), ...(more > 0 ? [more + ' more in the trace of the run.'] : []),
        ...manual.map((item) => 'to check by hand: ' + item)];
    }
    case 'look@1': {
      const { verdict, notes } = content as LookOutput;
      const found = findings(notes);
      return [verdict + (found.length ? ':' : '.'), ...found.slice(0, maxFindings)];
    }
    case 'intake@1': {
      const { destination, reason } = content as IntakeOutput;
      return destination === 'needs_input' ? undefined : [reason];
    }
    case 'spec@1':
      return [(content as SpecOutput).summary];
    case 'dev@1': {
      const { outcome, message } = content as { outcome: string; message: string };
      return outcome === 'candidate' ? [message] : undefined;
    }
    default:
      return undefined;
  }
}

function quoted(said: Said): string {
  if (typeof said !== 'string') return quoted(said.text) + ' (' + sourceLink(said.url) + ')';
  const short = line(said, maxLine);
  return short.length < line(said, Infinity).length ? short + '…' : short;
}

/** One list entry per agent. An agent that asked a question or gave up is quoted by that comment already. */
export function voiceLines(voices: Voice[]): string[] {
  return voices.flatMap((voice) => {
    const [first, ...others] = speech(voice) ?? [];
    if (!first?.trim()) return [];
    return [
      '- **' + voice.persona + '** (' + voice.role + '): ' + quoted(first),
      ...others.map((item) => '  - ' + quoted(item)),
    ];
  });
}
