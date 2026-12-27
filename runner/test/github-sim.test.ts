import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { GitHubTransportError } from '../src/github.js'
import { SimulatedGithub, simBotId } from '../src/github-sim.js'
import { fixturesDir } from '../src/sim/scenario.js'

test('the simulated GitHub creates, adopts and updates issues like the real port', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'neon-sim-issues-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const repo = { owner: 'neon-sim', name: 'shelf', id: 4242 }
  SimulatedGithub.init(join(dir, 'gh'), repo, join(fixturesDir, 'recette'))
  const gh = new SimulatedGithub(join(dir, 'gh'))
  t.after(() => gh.close())

  const story = gh.createIssue('Existing story', 'Valid criteria', ['story'])
  const marker = '<!-- neon:lot:lot-pilote:story:US2 -->'
  gh.createIssue('Copy', 'Pasted\n\n' + marker, ['neon:proposed'])
  const draft = { marker, title: 'US2', body: 'Criteria', labels: ['neon:proposed'] }

  gh.armFault('issue')
  await assert.rejects(gh.getOrCreateIssue(repo, draft, true), GitHubTransportError)
  const adopted = await gh.getOrCreateIssue(repo, draft, true)
  assert.equal(adopted?.authorId, simBotId)
  assert.equal(gh.snapshot().counters.issueCreates, 1)

  const updated = await gh.updateIssue(repo, story, { labels: ['story', 'neon:proposed'] })
  assert.deepEqual(updated.labels, ['story', 'neon:proposed'])
  assert.deepEqual((await gh.listIssuesByLabel(repo, 'neon:proposed')).map((item) => item.number), [story, 2, adopted!.number])
  assert.deepEqual((await gh.listIssuesByLabel(repo, 'story')).map((item) => [item.number, item.authorType]), [[story, 'User']])
})
