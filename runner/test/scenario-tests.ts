// Registers scenario files as tests. `node --test` runs test files in parallel, so the scenarios are spread over
// several of them; every scenario belongs to exactly one part.
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { loadScenarios, runScenario } from '../src/sim/scenario.js';

const parts = 14;

export function scenarioTests(part: number): void {
  const directory = join(fileURLToPath(new URL('../../', import.meta.url)), 'test', 'scenarios');
  for (const [index, scenario] of loadScenarios([directory]).entries()) {
    if (index % parts !== part) continue;
    test('scenario ' + scenario.id + ': ' + scenario.title, async () => {
      const report = await runScenario(scenario);
      assert.deepEqual(report.failures, [], JSON.stringify(report.events, null, 1));
    });
  }
}
