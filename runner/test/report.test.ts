import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { ReportOutput } from '../src/outputs.js';
import { factsOf, picturesDir, recordSchema, reportBody, reportSubject, unusableReport, type Fact, type History, type RequestRecord } from '../src/report.js';
import { State, type EventInput, type Run } from '../src/state.js';
import { writeSite } from '../src/trace/site.js';

const at = Date.parse('2027-01-04T09:00:00Z');
const minute = 60_000;
const fact = (id: string, kind: Fact['kind'], text: string, who = 'Marcel'): Fact => ({ id, at, kind, who, text, events: [] });
const facts = [
  fact('F1', 'milestone', 'asks: "A game".', 'maintainer'), fact('F2', 'step', 'reads the request.', 'Monique'), fact('F3', 'choice', 'chooses blue.', 'Gérard'),
  fact('F4', 'left', 'leaves this to be checked by hand: the sound.', 'Bernard'), fact('F5', 'milestone', 'closes the request.'),
];
const told: ReportOutput = {
  language: 'fr', title: 'Un jeu <b>sage</b>', story: [{ text: 'Il fallait un jeu.', facts: ['F1', 'F2'] }, { text: 'Il est là.', facts: ['F5'] }],
  choices: [{ text: 'Gérard a pris le bleu.', facts: ['F3'] }], failures: [], interventions: [], left: [{ text: 'Écouter le son.', facts: ['F4'] }],
};
const record: RequestRecord = {
  request: { title: 'A game', body: 'A game.' }, issue: 3, project: { owner: 'neon-sim', name: 'game' }, created: true, outcome: 'done', facts,
  sources: [{ id: 'W1', question: 'How long is a loan?', text: 'A loan lasts 21 days.', quote: '<i>21 days</i>', source: 'https://www.library.example.org/loans?for=(books)', readOn: '2027-01-04' }],
  online: { url: 'https://game.apps.example.test', outcome: 'online' },
  figures: { askedAt: at, endedAt: at + 95 * minute, workedMs: 40 * minute, turns: 12, tokens: 1234567, stories: 2, corrections: 1 },
  pictures: [{ file: '1.png', story: 'US1', visit: 'Play', about: 'the end of the visit' }, { file: '2.png', story: 'US2', visit: 'Win', about: 'lost since' }],
};

test('a report is refused when it leaves a fact out, makes one up or fills a section without facts', () => {
  assert.equal(unusableReport(facts, told), undefined);
  assert.match(unusableReport(facts, { ...told, left: [] })!, /Not told in `left`: F4\./);
  assert.match(unusableReport(facts, { ...told, story: [{ text: 'Tout.', facts: ['F1', 'F5', 'F9'] }] })!, /These facts do not exist: F9\./);
  // Told in the wrong place is not told.
  assert.match(unusableReport(facts, { ...told, choices: [], story: [{ text: 'Tout.', facts: ['F1', 'F3', 'F5'] }] })!, /Not told in `choices`: F3\./);
  assert.match(unusableReport(facts, { ...told, failures: [{ text: 'Rien de grave.', facts: ['F2'] }] })!, /`failures` must be empty/);
});

test('the comment tells the story, or gives the facts when there is none', () => {
  const body = reportBody(record, told, 'Martine', 'https://neon.example.test/');
  assert.match(body, /^## Un jeu/);
  assert.match(body, /\[Ouvrir l’application\]\(https:\/\/game\.apps\.example\.test\) · \[Le dépôt\]\([^)]+neon-sim\/game\) · \[[^\]]+\]\(https:\/\/neon\.example\.test\/requests\/3\.html\)/);
  assert.match(body, /### Qui est intervenu\n\nPersonne/);
  assert.doesNotMatch(body, /Ce qui a coincé/);
  assert.match(body, /- De la demande à la fin : 1 h 35 min\n- Temps de travail des agents : 40 min\n/);
  assert.match(body, /- Jetons utilisés : 1 234 567\n/);
  assert.match(body, /— Martine$/);
  assert.match(body, /### D’où viennent les informations\n\n- A loan lasts 21 days\. — \[library\.example\.org\]\(https:\/\/www\.library\.example\.org\/loans\?for=%28books%29\), lu le 2027-01-04\n/);
  assert.doesNotMatch(reportBody({ ...record, sources: [] }, told, 'Martine'), /D’où viennent/);

  const plain = reportBody(record, undefined, 'Martine');
  assert.match(plain, /^## A game\n/);
  assert.match(plain, /- Gérard: chooses blue\.\n- Bernard: leaves this/);
  assert.doesNotMatch(plain, /Monique|requests\/3|— Martine/);
  assert.equal(reportSubject(record), 'A game is done, with 1 point left to you');
  assert.equal(reportSubject({ ...record, outcome: 'dropped', facts: [], online: { url: '', outcome: 'failed' } }), 'A game is dropped, but not online');
});

test('the facts say who stepped in, and count once what was tried again', () => {
  const desk: Run = { runId: 'desk-1', repoId: 1, issueNumber: 3, profile: 'desk', stage: 'hand-over', status: 'closed', baseRef: 'main', branch: 'none', brief: record.request, createdAt: at, updatedAt: at };
  let seq = 0;
  const event = (type: EventInput['type'], data: Record<string, unknown>, fields: Partial<EventInput> = {}) =>
    ({ id: ++seq, eventId: 'e' + seq, schemaVersion: 1, seq, type, at: at + seq * minute, actor: 'controller', runId: 'desk-1', data, ...fields });
  const history: History = {
    desk, project: record.project, runs: [desk], artifacts: [], lots: [], questions: [], manual: [], outcome: 'done', endedAt: at + 60 * minute, persona: (role) => role,
    events: [
      event('run.admitted', {}, { actor: 'github:17' }), event('effect.confirmed', { type: 'repository', actionKey: 'repository-1' }), event('decision.recorded', { decision: 'other-name', name: 'game' }),
      event('effect.confirmed', { type: 'repository', actionKey: 'repository-2', remoteId: 9 }), event('step.finished', { outcome: 'interrupted' }, { stepId: 'spec' }),
      event('step.finished', { outcome: 'invalid_output' }, { stepId: 'spec' }), event('effect.uncertain', { type: 'issue' }), event('control.started', {}, { runId: undefined }),
      event('control.paused', { reason: 'maintenance' }, { runId: undefined, actor: 'operator' }), event('control.paused', { reason: 'Four runs are blocked.' }, { runId: undefined }),
      event('intervention.recorded', { reason: 'Claude freed the disk.' }, { runId: undefined, actor: 'operator' }), event('run.resumed', { cause: 'answer', questionId: 'Q1', answer: 'Two players.' }, { actor: 'github:17' }),
    ],
  };
  const found = factsOf(history);
  assert.deepEqual(found.map(({ id }) => id), found.map((_, index) => 'F' + (index + 1)));
  const of = (kind: Fact['kind']) => found.filter((item) => item.kind === kind).map(({ who, text }) => who + ' ' + text);
  assert.equal(of('milestone').filter((text) => text.includes('creates the private repository')).length, 1, 'a taken name creates nothing');
  assert.deepEqual(of('failure').map((text) => text.slice(0, 60)), [
    'controller has spec start 2 turns again: the first try was cut s'.slice(0, 60), 'controller does not get the answer of GitHub to one write, and'.slice(0, 60),
    'controller stops the whole team by himself. Four runs are blocked.'.slice(0, 60),
  ]);
  assert.deepEqual(of('intervention').map((text) => text.slice(0, 40)), [
    'operator the program that runs the team starts'.slice(0, 40), 'operator pauses the whole team. maintenance'.slice(0, 40), 'operator Claude freed the disk.',
    'maintainer answers the question Q1: Two players.'.slice(0, 40),
  ]);
});

test('a request that is over has its page, with its pictures and without markup from the agents', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'neon-report-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const statePath = join(directory, 'state.sqlite3');
  const state = new State(statePath);
  t.after(() => state.close());
  const run: Run = {
    runId: 'report-1', repoId: 1, issueNumber: 3, profile: 'report', stage: 'report', status: 'closed', baseRef: 'main', branch: 'none', brief: record.request, createdAt: at, updatedAt: at,
  };
  state.initRepo(run.repoId, at);
  state.addRun(run);
  state.addArtifact({ runId: run.runId, stepId: 'report', attemptId: 'r1', role: 'controller', roleVersion: 'report-1', schema: recordSchema, createdAt: at, content: record });
  state.addArtifact({ runId: run.runId, stepId: 'report', attemptId: 'r1-report-1', role: 'report', roleVersion: 'report@1.0.0', schema: 'report@1', createdAt: at, content: told });
  const pictures = join(picturesDir(statePath), run.runId);
  mkdirSync(pictures, { recursive: true });
  writeFileSync(join(pictures, '1.png'), 'picture');
  const out = join(directory, 'site');
  const options = { repos: new Map([[1, 'neon-sim/desk']]), picturesFrom: picturesDir(statePath), now: at };

  // Refused answers stay in the state: without the event that accepts one, the page gives the facts alone.
  assert.deepEqual(writeSite(state, out, options), { runs: 1, requests: 1 });
  assert.match(readFileSync(join(out, 'requests', '3.html'), 'utf8'), /<html lang="en">.*Nobody could tell this request/s);

  state.appendEvent({ type: 'run.finished', at, actor: 'controller', repoId: 1, issueNumber: 3, runId: run.runId, data: { status: 'closed', reason: 'told' } });
  writeSite(state, out, options);
  const page = readFileSync(join(out, 'requests', '3.html'), 'utf8');
  assert.match(page, /<html lang="fr">/);
  assert.match(page, /Un jeu &lt;b&gt;sage&lt;\/b&gt;/);
  assert.match(page, /Gérard a pris le bleu\.<sup><a href="#F3">F3<\/a><\/sup>/);
  assert.match(page, /<tr id="F3">/);
  assert.match(page, /A loan lasts 21 days\. <a href="[^"]+" rel="noreferrer">www\.library\.example\.org<\/a>, lu le 2027-01-04<br><q class="muted">&lt;i&gt;21 days/);
  assert.match(page, /src="\.\.\/pictures\/report-1\/1\.png"/);
  assert.doesNotMatch(page, /2\.png|<script/, 'a picture that is gone is left out');
  assert.equal(readFileSync(join(out, 'pictures', run.runId, '1.png'), 'utf8'), 'picture');
  assert.match(readFileSync(join(out, 'index.html'), 'utf8'), /<h2>Requests<\/h2>.*href="requests\/3\.html"/s);

  // A repository Neon no longer follows takes its pages with it.
  assert.deepEqual(writeSite(state, out, { ...options, repos: new Map([[2, 'neon-sim/shelf']]) }), { runs: 0, requests: 0 });
  assert.deepEqual([readdirSync(join(out, 'requests')), readdirSync(join(out, 'pictures')), existsSync(join(out, 'index.html'))], [[], [], true]);
});
