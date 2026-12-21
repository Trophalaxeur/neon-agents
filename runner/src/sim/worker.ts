// In-process worker for simulation runs without Podman: scripted dev turns, and the project's real verifier
// run on the exported candidate archive. It executes the verifier without a container, so it is only meant
// for the synthetic seeds under runner/fixtures/.
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { WorkerRequest, WorkerResponse } from '../worker/index.js';
import type { Change } from '../worker/protocol.js';
import { scriptedRole, scriptedTurn } from './script.js';

type Finished = Extract<WorkerResponse, { state: 'finished' }>;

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
        this.candidates.set(request.runId, Object.entries(turn.files).map(([path, text]) => {
          const bytes = Buffer.from(text);
          return { path, content: bytes.toString('base64'), mode: '100644', bytes: bytes.length };
        }));
        this.finish(request.attemptId, {
          outcome: turn.outcome, message: turn.message, sessionId: 'sim-thread', ...(turn.hypotheses ? { hypotheses: turn.hypotheses } : {}),
        });
        return { ok: true, state: 'running' };
      }
      case 'verifyStart': {
        const passed = this.verify(request.runId, request.sha);
        this.finish(request.attemptId, { outcome: 'verification', sha: request.sha, passed });
        return { ok: true, state: 'running' };
      }
    }
  }

  private finish(attemptId: string, result: Finished['result']): void {
    this.finished.set(attemptId, { ok: true, state: 'finished', result });
  }

  private verify(runId: string, sha: string): boolean {
    const dir = mkdtempSync(join(tmpdir(), 'neon-sim-verify-'));
    try {
      execFileSync('tar', ['--extract', '--file', join(this.spool, runId, 'candidate.tar'), '--directory', dir,
        '--no-same-owner', '--no-same-permissions']);
      const run = spawnSync('/bin/bash', [join(this.spool, runId, 'verify.sh')], {
        cwd: dir, env: { PATH: '/usr/bin:/bin', LC_ALL: 'C' }, encoding: 'utf8', timeout: 60_000,
      });
      const passed = run.status === 0;
      this.verifications.push({ runId, sha, passed, output: (run.stdout + run.stderr).slice(-2000) });
      return passed;
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
}
