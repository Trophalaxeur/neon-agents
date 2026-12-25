// In-process test environment for simulation runs: it runs nothing, and answers what the scenario says.
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { AppsRequest, AppsResponse, AppsResult } from '../apps/protocol.js';

/** `lost`: it forgets the deployment, as after a restart. `down`: it does not answer. */
export const appOutcomes = ['online', 'refused', 'failed', 'lost', 'down'] as const;

export class InProcessApps {
  /** The deployments it was asked for. */
  readonly asked: { sha: string; visits: number; packages: boolean }[] = [];
  private readonly results = new Map<string, AppsResult>();
  private running: string | undefined;

  constructor(private readonly spool: string, private readonly outcomes: readonly (typeof appOutcomes)[number][]) {}

  async handle(request: AppsRequest): Promise<AppsResponse> {
    const { op, name, sha } = request;
    const outcome = this.outcomes[Math.min(this.asked.length, this.outcomes.length - 1)]!;
    if (outcome === 'down') throw new Error('connect ECONNREFUSED');
    if (op === 'status') {
      // One pass sees it at work, the next one its end.
      if (this.running === sha) {
        this.running = undefined;
        return { ok: true, state: 'running' };
      }
      const result = this.results.get(sha);
      return result ? { ok: true, state: 'finished', result } : { ok: true, state: 'missing' };
    }
    if (!existsSync(join(this.spool, name, sha + '.tar'))) throw new Error('No archive was left');
    this.asked.push({ sha, visits: request.visits.length, packages: request.packages === true });
    this.running = sha;
    this.results.delete(sha);
    if (outcome === 'online') this.results.set(sha, { outcome, sha });
    else if (outcome !== 'lost') this.results.set(sha, { outcome, sha, reason: 'The application stopped as soon as it started.', log: 'Error: unknown format' });
    return { ok: true, state: 'running' };
  }
}
