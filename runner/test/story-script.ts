// Scripted story ports for simulation tests. Every call is appended to a log file before and after it
// runs, so a parent process can count calls across a SIGKILL of the process that made them.
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import type { CheckSpec, DevResult, QaVerdict, StoryBrief, StoryPorts } from '../src/graphs/story.js';

export type Behaviour = 'pass' | 'fail' | 'concerns' | 'hang' | 'throw';

export interface StoryScript {
  /** Dev result per cycle (index 0 = first attempt). */
  dev: DevResult[];
  /** Behaviour per check name and candidate SHA. */
  checks: Record<string, Record<string, Behaviour>>;
  /** QA behaviour per candidate SHA; `fail`: the review did not run. */
  qa: Record<string, Behaviour>;
  /** Behaviours that only apply to the first call of a port key, e.g. 'check:tests:<sha>'. */
  once?: Record<string, Behaviour>;
}

export interface CallEntry {
  port: 'dev' | 'check' | 'qa';
  key: string;
  phase: 'start' | 'end';
  pid: number;
  feedback?: string[];
}

export function readCalls(log: string): CallEntry[] {
  if (!existsSync(log)) return [];
  return readFileSync(log, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line) as CallEntry);
}

export function countStarts(log: string, key: string): number {
  return readCalls(log).filter((entry) => entry.key === key && entry.phase === 'start').length;
}

export const briefFixture = (runId: string): StoryBrief => ({
  runId, baseSha: 'a'.repeat(40), criteria: ['`shelf stats` prints the number of books read'],
  checks: [
    { name: 'lint', run: 'npm run lint', blocking: true },
    { name: 'tests', run: 'npm test', blocking: true },
  ],
  qa: true, fixCycles: 2,
});

export class ScriptedStory implements StoryPorts {
  constructor(private readonly script: StoryScript, private readonly log: string) {}

  async dev(input: { cycle: number; feedback: string[] }): Promise<DevResult> {
    const key = 'dev:' + input.cycle;
    this.write({ port: 'dev', key, phase: 'start', pid: process.pid, feedback: input.feedback });
    const result = this.script.dev[input.cycle - 1];
    if (!result) throw new Error('No scripted dev result for cycle ' + input.cycle);
    this.write({ port: 'dev', key, phase: 'end', pid: process.pid });
    return result;
  }

  async check(check: CheckSpec, sha: string): Promise<{ passed: boolean; log: string }> {
    const key = 'check:' + check.name + ':' + sha;
    const behaviour = await this.play('check', key, this.script.checks[check.name]?.[sha] ?? 'pass');
    return { passed: behaviour === 'pass', log: check.run + (behaviour === 'pass' ? ' passed' : ' failed: expected 3, got 2') };
  }

  async qa(sha: string): Promise<Pick<QaVerdict, 'verdict' | 'notes'>> {
    const behaviour = await this.play('qa', 'qa:' + sha, this.script.qa[sha] ?? 'pass');
    if (behaviour === 'fail') return { verdict: 'not_run', notes: 'The qa agent failed.' };
    return behaviour === 'concerns'
      ? { verdict: 'concerns', notes: 'Empty shelf case not covered' }
      : { verdict: 'pass', notes: 'Criteria met' };
  }

  private async play(port: 'check' | 'qa', key: string, scripted: Behaviour): Promise<Behaviour> {
    const first = countStarts(this.log, key) === 0;
    this.write({ port, key, phase: 'start', pid: process.pid });
    const behaviour = first ? this.script.once?.[key] ?? scripted : scripted;
    // A pending timer keeps the process alive until the parent kills it.
    if (behaviour === 'hang') await new Promise(() => setInterval(() => undefined, 60_000));
    if (behaviour === 'throw') throw new Error('Scripted infrastructure failure on ' + key);
    this.write({ port, key, phase: 'end', pid: process.pid });
    return behaviour;
  }

  private write(entry: CallEntry): void {
    appendFileSync(this.log, JSON.stringify(entry) + '\n');
  }
}
