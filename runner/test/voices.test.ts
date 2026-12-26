import assert from 'node:assert/strict';
import { test } from 'node:test';
import { leakedSecrets } from '../src/sim/script.js';
import { commitLink, failedChecks } from '../src/story.js';
import { voiceLines, type Voice } from '../src/voices.js';

const bernard = (content: unknown): Voice => ({ persona: 'Bernard', role: 'qa', schema: 'qa@1', content });
const gerard = (content: unknown): Voice => ({ persona: 'Gérard', role: 'dev', schema: 'dev@1', content });

test('each finding of the quality review is an entry of its own, and a long list points to the trace', () => {
  const notes = Array.from({ length: 12 }, (_, index) => '- finding ' + (index + 1)).join('\n\n');
  const lines = voiceLines([bernard({ verdict: 'concerns', notes })]);
  assert.equal(lines[0], '- **Bernard** (qa): concerns:');
  assert.equal(lines[1], '  - finding 1');
  assert.equal(lines.length, 12);
  assert.equal(lines.at(-1), '  - 2 more in the trace of the run.');
  assert.deepEqual(voiceLines([bernard({ verdict: 'pass', notes: '' })]), ['- **Bernard** (qa): pass.']);
  assert.deepEqual(voiceLines([bernard({ verdict: 'pass', notes: '', manual: ['Open the page.'] })]), ['- **Bernard** (qa): pass:', '  - to check by hand: Open the page.']);
});

test('what an agent says cannot leak a credential, call somebody or break out of its entry', () => {
  const [entry, ...others] = voiceLines([gerard({ outcome: 'candidate', message: 'Done @octocat.\n\n# Title <!-- neon:x --> ' + leakedSecrets + ' ' + 'x'.repeat(700) })]);
  assert.deepEqual(others, []);
  assert.doesNotMatch(entry!, /NEON_SENTINEL|ghp_|sk-proj|ops@|@octocat|<!--|\n/);
  assert.ok(entry!.endsWith('…'));
});

test('a silent agent is named, and one quoted by the question or the block is not repeated', () => {
  assert.deepEqual(voiceLines([{ persona: 'Bernard', role: 'qa' }]), ['- **Bernard** (qa): no usable answer.']);
  assert.deepEqual(voiceLines([
    gerard({ outcome: 'blocked', message: 'It cannot be done.' }), gerard({ outcome: 'candidate', message: ' ' }),
    { persona: 'Monique', role: 'triage', schema: 'triage@1', content: { route: 'needs_input', reason: 'Scope.', refs: [], question: 'Which year?' } },
    { persona: 'Martine', role: 'planner', schema: 'planner@1', content: { outcome: 'blocked', message: 'No.', stories: [], justification: '' } },
  ]), []);
});

test('what was looked up is quoted with a link to its page, and what was not found is said', () => {
  const fact = (text: string, url: string) => ({ text, url, quote: 'q', published: '' });
  assert.deepEqual(voiceLines([{ persona: 'Colette', role: 'research', schema: 'research@1', content: { answers: [
    { question: 'How long is a loan?', facts: [fact('21 days.', 'https://www.library.example.org/loans'), fact('x'.repeat(700), 'https://a.example.org/b)[c](https://evil.example')], missing: 'Two pages disagree.' },
    { question: 'Is it free?', facts: [], missing: 'No page says it.' },
  ] } }]), [
    '- **Colette** (research): looked this up on the web:',
    '  - 21 days. ([library.example.org](https://www.library.example.org/loans))',
    '  - ' + 'x'.repeat(600) + '… ([a.example.org](https://a.example.org/b%29%5Bc%5D%28https://evil.example))',
    '  - to be careful with: Two pages disagree.', '  - not found: Is it free? No page says it.',
  ]);
});

test('a failed check shows the end of its log, fenced and without a credential', () => {
  const log = Array.from({ length: 50 }, (_, index) => 'line ' + (index + 1)).join('\n') + '\n```\n</details> @octocat ' + leakedSecrets + '\n';
  const text = failedChecks([{ name: 'test', log }, { name: 'silent', log: ' \n' }]).join('\n');
  assert.match(text, /<summary>End of the test log<\/summary>/);
  assert.ok(text.includes('\nline 50\n') && !text.includes('line 22\n'));
  assert.match(text, /^The silent check failed and wrote nothing\.$/m);
  assert.equal(text.match(/```/g)?.length, 2);
  assert.equal(text.match(/<\/details>/g)?.length, 1);
  assert.doesNotMatch(text, /NEON_SENTINEL|ghp_|sk-proj|ops@|@octocat/);
});

test('a commit is shown by seven digits and links to the whole one', () => {
  const sha = 'e88dd7ad'.padEnd(40, '0');
  assert.equal(commitLink('https://github.com/neon-sim/shelf', sha), '[`e88dd7a`](https://github.com/neon-sim/shelf/commit/' + sha + ')');
});
