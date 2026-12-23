import assert from 'node:assert/strict';
import { test } from 'node:test';
import { leakedSecrets } from '../src/sim/script.js';
import { voiceLines, type Voice } from '../src/voices.js';

const odette = (content: unknown): Voice => ({ persona: 'Odette', role: 'qa', schema: 'qa@1', content });
const gerard = (content: unknown): Voice => ({ persona: 'Gérard', role: 'dev', schema: 'dev@1', content });

test('each finding of the quality review is an entry of its own, and a long list points to the trace', () => {
  const notes = Array.from({ length: 12 }, (_, index) => '- finding ' + (index + 1)).join('\n\n');
  const lines = voiceLines([odette({ verdict: 'concerns', notes })]);
  assert.equal(lines[0], '- **Odette** (qa, advisory): concerns:');
  assert.equal(lines[1], '  - finding 1');
  assert.equal(lines.length, 12);
  assert.equal(lines.at(-1), '  - 2 more in the trace of the run.');
  assert.deepEqual(voiceLines([odette({ verdict: 'pass', notes: '' })]), ['- **Odette** (qa, advisory): pass.']);
});

test('what an agent says cannot leak a credential, call somebody or break out of its entry', () => {
  const [entry, ...others] = voiceLines([gerard({ outcome: 'candidate', message: 'Done @octocat.\n\n# Title <!-- neon:x --> ' + leakedSecrets + ' ' + 'x'.repeat(700) })]);
  assert.deepEqual(others, []);
  assert.doesNotMatch(entry!, /NEON_SENTINEL|ghp_|sk-proj|ops@|@octocat|<!--|\n/);
  assert.ok(entry!.endsWith('…'));
});

test('a silent agent is named, and one quoted by the question or the block is not repeated', () => {
  assert.deepEqual(voiceLines([{ persona: 'Odette', role: 'qa' }]), ['- **Odette** (qa, advisory): no usable answer.']);
  assert.deepEqual(voiceLines([
    gerard({ outcome: 'blocked', message: 'It cannot be done.' }), gerard({ outcome: 'candidate', message: ' ' }),
    { persona: 'Josiane', role: 'triage', schema: 'triage@1', content: { route: 'needs_input', reason: 'Scope.', refs: [], question: 'Which year?' } },
    { persona: 'Martine', role: 'planner', schema: 'planner@1', content: { outcome: 'blocked', message: 'No.', stories: [], justification: '' } },
  ]), []);
});
