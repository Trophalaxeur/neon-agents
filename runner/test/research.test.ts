import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseOutput, type ResearchOutput } from '../src/outputs.js';
import { dayOf, findingsOf, privateIn, sourceLink, unusableFindings, unusableQuestions } from '../src/research.js';

const question = 'How long is a loan?';
const fact = (url: string, published = '') => ({ text: 'A loan lasts 21 days.', url, quote: '21 days', published });
const answer = (facts: ReturnType<typeof fact>[], missing = '', asked = question) => ({ question: asked, facts, missing });

test('a question that holds something private is not asked, and the refusal does not repeat it', () => {
  for (const text of [
    'Who is ops@example.org?', 'Who answers at 01 23 45 67 89?', 'Who answers at +33 1 23 45 67 89?', 'Which printer is at 192.168.0.10?', 'What runs on printer.lan?', 'What answers at 10.0.0.12?',
    'What is the land plan at 12 bis, rue des Lilas?', 'Who lives at 221 Baker Street?', 'What did Odile FICTIVE write?', 'What is the shoe size of odile-fictive?',
  ]) {
    assert.ok(privateIn(text, ['Odile Fictivé']), text);
    const refused = unusableQuestions([question, text], true, ['Odile Fictivé'])!;
    assert.match(refused, /^Question 2 of `research` holds/);
    assert.doesNotMatch(refused, /ops@|23 45|192\.168|\.lan|Lilas|Baker|Odile/i);
  }
  for (const text of [
    question, 'What is the standard VAT rate in France on 1 January 2026?', 'Until when is Node.js 24.24.0 supported?', 'Which thickness of insulation does RE2020 ask for a 40 m² garage?',
    'What does article 1792-4-1 of the Code civil say?', 'How many metres apart are the stops of route 66?', 'What is the population of Fictiveville?',
    'Until when are Node.js 10.24.1 and Ubuntu 10.04.4 supported?',
  ]) assert.equal(privateIn(text, ['Fictive', ' ']), undefined, text);
  assert.equal(unusableQuestions([question], true, []), undefined);
  assert.equal(unusableQuestions([], false, []), undefined);
  assert.match(unusableQuestions([question], false, [])!, /Nobody can search/);
});

test('an answer counts when each question has one and every page was opened', () => {
  const pages = ['https://www.library.example.org/loans/#top'];
  const refused = (answers: ReturnType<typeof answer>[], questions = [question]) => unusableFindings(questions, { answers }, pages, '2026-12-25');
  assert.equal(refused([answer([fact('http://library.example.org/loans', '2026-12')])]), undefined);
  assert.equal(refused([answer([], 'No page says it.')]), undefined);
  assert.match(refused([answer([])])!, /say in `missing`/);
  assert.match(refused([answer([], 'x', 'How long?')])!, /Answer this question once.*nobody asked/);
  assert.match(refused([answer([], 'x'), answer([], 'y')])!, /Answer this question once/);
  for (const url of ['https://library.example.org/', 'https://library.example.org/loans?for=me', 'javascript:alert(1)', 'https://me:you@library.example.org/loans', 'loans']) {
    assert.match(refused([answer([fact(url)])])!, /You did not open/, url);
  }
  assert.match(refused([answer([fact(pages[0]!, '2027')])])!, /in the future/);
});

test('a link in a sentence is dropped, since nobody checked it', () => {
  const missing = 'The [ministry](https://evil.example/?a=(b) says so on https://www.evil.example/path?x=1, ![x](http://evil.example/p.png) or www.evil.example/y and ftp://evil.example.';
  const parsed = parseOutput('research@1', { answers: [{ ...answer([fact('https://library.example.org/loans')], missing) }] });
  assert.ok(parsed.ok);
  const [{ facts, missing: said }] = (parsed.value as ResearchOutput).answers as [ResearchOutput['answers'][number]];
  assert.doesNotMatch(said, /:\/\/|www\.|\]\(/);
  assert.match(said, /^The ministry says so on evil\.example x or evil\.example/);
  assert.equal(facts[0]!.url, 'https://library.example.org/loans');
  assert.ok(!parseOutput('research@1', { answers: [answer([{ ...fact('https://library.example.org/'), text: '[](https://evil.example/)' }])] }).ok);
});

test('facts keep their names over the searches of a request', () => {
  const first = { content: { answers: [answer([fact('https://a.example.org/', '2026'), fact('https://b.example.org/')]), answer([], 'Nothing.', 'Is it free?')] }, readOn: '2026-12-24' };
  const second = { content: { answers: [answer([fact('https://c.example.org/')], 'Two pages disagree.')] }, readOn: '2026-12-25' };
  const { facts, notFound } = findingsOf([first, second]);
  assert.deepEqual(facts.map(({ id, source, published, readOn }) => [id, source, published, readOn]), [
    ['W1', 'https://a.example.org/', '2026', '2026-12-24'], ['W2', 'https://b.example.org/', undefined, '2026-12-24'], ['W3', 'https://c.example.org/', undefined, '2026-12-25'],
  ]);
  assert.deepEqual(notFound, [{ question: 'Is it free?', why: 'Nothing.' }, { question, why: 'Two pages disagree.' }]);
  assert.equal(dayOf(new Date(2026, 0, 5, 23, 59).getTime()), '2026-01-05');
  assert.equal(sourceLink('https://www.example.org/a_(b)?c=*d*'), '[example.org](https://www.example.org/a%5F%28b%29?c=%2Ad%2A)');
});
