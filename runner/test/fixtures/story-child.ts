// Controller stand-in for crash tests: `begin` admits a run and drives its story graph,
// `recover` resumes every open story attempt. The parent kills it with SIGKILL mid-graph.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { NodeSqliteSaver } from '../../src/graphs/checkpointer.js';
import { StoryLifecycle } from '../../src/graphs/lifecycle.js';
import { buildStoryGraph } from '../../src/graphs/story.js';
import { State, type Run } from '../../src/state.js';
import { ScriptedStory, briefFixture, type StoryScript } from '../story-script.js';

export const runId = '00000000-0000-4000-8000-000000000010';

const [dir, mode] = process.argv.slice(2);
if (!dir || (mode !== 'begin' && mode !== 'recover')) throw new Error('usage: story-child <dir> begin|recover');

const script = JSON.parse(readFileSync(join(dir, 'script.json'), 'utf8')) as StoryScript;
const state = new State(join(dir, 'neon.db'));
const saver = new NodeSqliteSaver(join(dir, 'graphs.db'));
const graph = buildStoryGraph(new ScriptedStory(script, join(dir, 'calls.log')), saver, {
  retry: { maxAttempts: 1 }, timeoutMs: 60_000,
});
const lifecycle = new StoryLifecycle(state, graph, (run) => briefFixture(run.runId));

if (mode === 'begin') {
  const now = Date.now();
  const run: Run = {
    runId, repoId: 42, issueNumber: 21, profile: 'story', stage: 'story', status: 'queued',
    baseRef: 'main', branch: 'neon/lot-pilote/us-1', baseSha: 'a'.repeat(40),
    brief: { title: 'Add reading statistics', body: 'US 1' }, createdAt: now, updatedAt: now,
  };
  state.initRepo(run.repoId, now);
  state.addRun(run);
  lifecycle.begin(run);
}
const outcomes = mode === 'begin' ? [await lifecycle.drive(runId)] : await lifecycle.recover();
process.stdout.write(JSON.stringify(outcomes));
saver.close();
state.close();
