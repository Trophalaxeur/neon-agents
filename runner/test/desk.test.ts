import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { repoContractV2Schema } from '../src/config.js';
import { addedRules, handOverBody, requestDraft, specificationPath, specificationText } from '../src/desk.js';
import { projectKinds, type SpecOutput } from '../src/outputs.js';
import { templateFiles } from '../src/templates.js';

const source = { repo: { owner: 'Example', name: 'front-desk' }, issue: 4 };
const request = { title: 'Un morpion', body: 'Style médiéval.\n\nÀ deux joueurs. <!-- neon:x -->\n' };
const spec: SpecOutput = {
  title: 'Morpion', summary: 'Un jeu pour deux.', examples: ['Trois croix alignées : la croix gagne.'], outOfScope: [], open: ['Le nom du site ?'],
  sections: [{ heading: 'Partie', rules: [{ text: 'La croix commence.', added: true }, { text: 'Deux joueurs\nalternent.', added: false }] }],
};

for (const kind of projectKinds) {
  test('a new `' + kind + '` project passes its own checks before any agent touches it', (t) => {
    const root = mkdtempSync(join(tmpdir(), 'neon-template-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const files = templateFiles(kind, { name: 'morpion', title: 'Croix & <ronds>', description: 'Un jeu pour deux.', owner: 'Example', year: '2026' });
    for (const [path, text] of Object.entries(files)) {
      assert.doesNotMatch(text, /\{\{/, path);
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), text);
    }
    assert.match(files.LICENSE!, /2026 Example/);
    assert.doesNotMatch(files['public/index.html'] ?? '', /<ronds>/);
    const contract = repoContractV2Schema.parse(JSON.parse(files['.neon/config.json']!));
    assert.equal(contract.app !== undefined, kind === 'web', 'only a web project goes online');
    assert.deepEqual(contract.refs.spec, [specificationPath]);
    assert.ok(!contract.writePaths.some((path) => specificationPath.startsWith(path)), 'no agent rewrites the specification');
    for (const { name, run } of contract.checks) {
      // Without this variable a nested `node --test` would report to this one and run nothing.
      const { NODE_TEST_CONTEXT: _context, ...env } = process.env;
      const { status, stdout, stderr } = spawnSync('sh', ['-c', run], { cwd: root, encoding: 'utf8', env });
      assert.equal(status, 0, name + '\n' + stdout + stderr);
      if (name === 'test') assert.match(stdout, /pass [1-9]/);
    }
  });
}

test('the outside data of a new project go in its contract, and only an application shows some', () => {
  const marks = { name: 'morpion', title: 'Morpion', description: 'Un jeu.', owner: 'Example', year: '2026' };
  const contract = repoContractV2Schema.parse(JSON.parse(templateFiles('web', marks, ['neon-journal'])['.neon/config.json']!));
  assert.deepEqual([contract.app?.sources, contract.app?.data, contract.packages], [['neon-journal'], 'data/', 'npm']);
  assert.throws(() => templateFiles('command', marks, ['neon-journal']), /shows no outside data/);
});

test('the specification keeps the request word for word, and marks what was added', () => {
  const text = specificationText(spec, request, source, 'Josiane');
  assert.match(text, /^# Morpion\n\nUn jeu pour deux\.\n\n## The request, word for word\n\n> Un morpion\n>\n> Style médiéval\.\n>\n> À deux joueurs\./);
  assert.match(text, /\[front-desk #4\]\(https:\/\/github\.com\/Example\/front-desk\/issues\/4\)/);
  assert.match(text, /### Partie\n\n- La croix commence\. \*\(added\)\*\n- Deux joueurs alternent\.\n/);
  assert.match(text, /## For the maintainer only\n\n- Le nom du site \?\n$/);
  assert.doesNotMatch(text, /Out of scope/, 'an empty section is left out');
  assert.deepEqual(addedRules(spec), ['La croix commence.']);
});

test('the request opens the work in its project, with the way back to the desk', () => {
  const draft = requestDraft('run-1', request, source);
  assert.equal(draft.title, 'Un morpion');
  assert.ok(draft.body.startsWith('Style médiéval.') && draft.body.includes('Asked at the front desk: [front-desk #4]'), draft.body);
  assert.deepEqual([draft.marker, draft.labels], ['<!-- neon:request:run-1 -->', ['neon:request']]);
});

test('the hand-over says where the work goes on, what was settled and what is left to the maintainer', () => {
  const shared = { intake: 'Monique (front desk)', spec: 'Josiane (specifications)', reason: 'No project plays games.', project: { owner: 'Example', name: 'morpion' }, issue: 1 };
  const created = handOverBody({ ...shared, autonomous: true, created: { added: addedRules(spec), open: spec.open, sources: ['neon-journal'], address: 'https://morpion.example.org' } });
  for (const part of ['created the private repository [`morpion`]', '[morpion #1]', '  - La croix commence.', '- Le nom du site ?', 'never write them: `neon-journal`.', 'https://morpion.example.org', 'only a critical decision comes to you']) {
    assert.ok(created.includes(part), part + '\n' + created);
  }
  const existing = handOverBody({ ...shared, autonomous: false });
  assert.match(existing, /This request is about \[`morpion`\]/);
  assert.match(existing, /the project is supervised/);
  assert.doesNotMatch(existing, /specification/);
});
