// In-process worker for simulation runs without Podman: scripted dev turns, and the project's real verifier
// or checks run on the exported candidate archive. It executes them without a container, so it is only meant for
// the synthetic seeds under runner/fixtures/.
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { PlayReport, Visit } from '../look.js';
import type { WorkerRequest, WorkerResponse } from '../worker/index.js';
import { maxCheckLog, type Change } from '../worker/protocol.js';
import { scriptedRole, scriptedTurn } from './script.js';

type Finished = Extract<WorkerResponse, { state: 'finished' }>;

const blankPicture = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=';

export interface VerificationRecord {
  runId: string;
  sha: string;
  passed: boolean;
  output: string;
}

export class InProcessWorker {
  readonly verifications: VerificationRecord[] = [];
  private readonly finished = new Map<string, Finished>();
  private readonly candidates = new Map<string, Change[]>();

  constructor(private readonly spool: string) {}

  async handle(request: WorkerRequest): Promise<WorkerResponse> {
    switch (request.op) {
      case 'reconcile':
        return { ok: true, reconciled: true };
      case 'status':
        return this.finished.get(request.attemptId) ?? { ok: true, state: 'missing' };
      case 'stop':
        return { ok: true, state: 'missing' };
      case 'candidate':
        return { ok: true, files: this.candidates.get(request.runId) ?? [] };
      case 'start': {
        if (request.output) {
          const output = scriptedRole(request.prompt);
          this.finish(request.attemptId, output
            ? { outcome: 'output', message: '', output, sessionId: 'sim-thread' }
            : { outcome: 'blocked', message: 'No scripted output for this role.' });
          return { ok: true, state: 'running' };
        }
        const turn = scriptedTurn(request.prompt);
        this.candidates.set(request.runId, Object.entries(turn.files).flatMap(([path, text]) => {
          // Only the last turn is kept here, so there is nothing to remove from an earlier one.
          if (text === null) return [];
          const bytes = Buffer.from(text);
          return { path, content: bytes.toString('base64'), mode: '100644', bytes: bytes.length };
        }));
        this.finish(request.attemptId, {
          outcome: turn.outcome, message: turn.message, sessionId: 'sim-thread', ...(turn.hypotheses ? { hypotheses: turn.hypotheses } : {}),
        });
        return { ok: true, state: 'running' };
      }
      case 'verifyStart': {
        const { passed } = this.examine(request.runId, request.sha, [join(this.spool, request.runId, 'verify.sh')]);
        this.finish(request.attemptId, { outcome: 'verification', sha: request.sha, passed });
        return { ok: true, state: 'running' };
      }
      case 'checkStart': {
        const { passed, exitCode, output } = this.examine(request.runId, request.sha, ['-o', 'pipefail', '-c', request.command]);
        this.finish(request.attemptId, { outcome: 'check', sha: request.sha, passed, exitCode, log: output.slice(-maxCheckLog) });
        return { ok: true, state: 'running' };
      }
      case 'picture':
        return { ok: true, picture: blankPicture };
      case 'playStart':
        this.finish(request.attemptId, { outcome: 'play', sha: request.sha, report: this.play(request.visits) });
        return { ok: true, state: 'running' };
    }
  }

  /** No browser here: every step works, except those that name something `Missing`, and a visit ends on a blank picture. */
  private play(visits: Visit[]): PlayReport {
    return { started: true, log: '', visits: visits.map(({ name, steps }, index) => ({
      name, errors: [], text: '', shots: [{ file: (index + 1) + '.png', about: 'the end of the visit' }], steps: steps.map((step) => step.target.includes('Missing') ? { ...step, ok: false, error: 'Nothing matches ' + step.target + '.' } : { ...step, ok: true }),
    })) };
  }

  private finish(attemptId: string, result: Finished['result']): void {
    this.finished.set(attemptId, { ok: true, state: 'finished', result });
  }

  /** Runs bash with these arguments in the exported candidate. */
  private examine(runId: string, sha: string, script: string[]): { passed: boolean; exitCode: number; output: string } {
    const dir = mkdtempSync(join(tmpdir(), 'neon-sim-verify-'));
    try {
      execFileSync('tar', ['--extract', '--file', join(this.spool, runId, 'candidate.tar'), '--directory', dir,
        // Commits carry the virtual clock, ahead of the real one.
        '--no-same-owner', '--no-same-permissions', '--warning=no-timestamp']);
      const run = spawnSync('/bin/bash', script, {
        cwd: dir, env: { PATH: dirname(process.execPath) + ':/usr/bin:/bin', LC_ALL: 'C' }, encoding: 'utf8', timeout: 60_000,
      });
      const passed = run.status === 0;
      const output = run.stdout + run.stderr;
      this.verifications.push({ runId, sha, passed, output: output.slice(-2000) });
      return { passed, exitCode: run.status ?? 1, output };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
}
