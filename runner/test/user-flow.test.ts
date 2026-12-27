import assert from 'node:assert/strict';
import { test } from 'node:test';
import { decisionOptions } from '../src/story.js';
import type { UserOutput } from '../src/outputs.js';
import { blockOptions, leftBody, leftMail, type LeftFacts, type Matter } from '../src/user-flow.js';

const output = (answer: string, other: string): UserOutput => ({
  answer, guidance: 'Leave out the map.', reason: 'The town must agree.', critical: 'legal', dossier: {
    context: 'The request names the town.\nThe file `docs/spec.md` says nothing of a permit.', unknowns: ['Whether a permit exists: ask the town hall.'], advice: 'It is the safest.',
    choices: [{ answer, effect: 'No risk.', risk: 'No map.' }, { answer: other, effect: 'The map.', risk: 'A fine.' }],
  },
});
const story = { key: 'US2', title: 'Show the map', lot: 'lot-1@v1', others: 2 };
const facts = (matter: Matter, more: Partial<LeftFacts>): LeftFacts => ({ speaker: '**Ginette** (user)', matter, issue: 7, ...more });
const has = (body: string, ...parts: string[]) => { for (const part of parts) assert.ok(body.includes(part), part + '\nis missing from\n' + body); };

test('a decision left to the maintainer shows its pull request and one command per choice', () => {
  const matter: Matter = { key: 'D1', kind: 'decision', text: 'US2 has concerns:\n- No permit.', options: ['keep', 'fix'].map((option) => ({ option, effect: decisionOptions[option]!.effect })) };
  const body = leftBody(facts(matter, { story, output: output('fix', 'Ask the town first.'), pull: { number: 9, url: 'https://github.com/o/r/pull/9' } }));
  has(body, '**Ginette** (user) leaves D1 to you. It is critical: it involves a legal duty. The town must agree.', '**US2 · Show the map** (#7)', '> US2 has concerns:\n> - No permit.',
    '[pull request #9](https://github.com/o/r/pull/9/files)', '```\n/neon answer D1 fix\n```', '```\n/neon change Ask the town first.\n```', '- Whether a permit exists: ask the town hall.',
    '**Meanwhile**: US2 is not merged, and the stories of lot-1@v1 that come after it wait too.');
});

test('a blocked story left to the maintainer is reduced by two comments, or dropped by closing its issue', () => {
  const matter: Matter = { key: 'blocked-1', kind: 'block', text: 'US2 stopped.', options: blockOptions };
  const body = leftBody(facts(matter, { story: { ...story, others: 0 }, output: output('reduce', 'drop') }));
  assert.ok(!body.includes('give the request up'));
  has(body, 'leaves US2 to you.', 'then `/neon resume` in a second comment:\n```\n/neon change Leave out the map.\n```', 'To choose it, close #7.', '**Meanwhile**: US2 stays stopped.\n');
});

test('without a usable answer, the matter is left with the reason and the plain commands', () => {
  const matter: Matter = { key: 'Q1', kind: 'question', text: 'Which town?', options: [] };
  const found = { failure: 'The user agent failed 3 times in a row.' };
  const body = leftBody(facts(matter, found));
  has(body, 'leaves Q1 to you. The user agent failed 3 times in a row.', '> Which town?', '**Next**: comment `/neon answer Q1 <answer>`. To give the request up, close #7.');
  assert.ok(!body.includes('Your choices'));
  has(leftMail({ matter, ...found }), 'Which town?', 'failed 3 times');
});

test('what the role writes cannot break the comment it is quoted in', () => {
  const matter: Matter = { key: 'Q1', kind: 'question', text: 'Which town?', options: [] };
  const body = leftBody(facts(matter, { output: output('A\n```\n<!-- neon:x --> @everyone', 'B') }));
  assert.ok(!/<!--|@everyone/.test(body));
  assert.equal(body.split('\n').filter((item) => item.startsWith('```')).length, 4);
});
