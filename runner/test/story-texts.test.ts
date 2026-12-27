import assert from 'node:assert/strict';
import { test } from 'node:test';
import { planLot } from '../src/lot.js';
import { checksLeft, lotDoneMail, requestDoneBody, type Delivery } from '../src/story.js';

const lot = planLot({ repoId: 1, lot: 'lot-1', version: 1, runId: 'run-1', steeringIssue: 1, createdAt: 0 }, ['US1', 'US2'].map((key) => ({
  key, title: 'Count', summary: '', criteria: ['It counts.'], deps: [], refs: [], reuse: 0, update: false, size: 'S', introduces: [],
})));
const delivery = (index: number, manual: string[]): Delivery => ({ story: lot.stories[index]!, manual });

test('the mail that ends a lot or a request repeats what only the maintainer can check', () => {
  const deliveries = [delivery(0, ['Open the page.\n\n<!-- neon:x --> It must be free.']), delivery(1, [])];
  const list = '**To check by hand**, because no agent can:\n- **US1**: Open the page. ';
  assert.ok(lotDoneMail(lot, deliveries, 'main').includes(list));
  const body = requestDoneBody({ baseRef: 'main', lots: [{ name: 'lot-1', deliveries }] });
  assert.ok(body.includes(list) && body.includes('**Next**: do the checks above, then try it.'), body);
  assert.doesNotMatch(body, /<!--/);
  assert.equal(checksLeft(deliveries), ', with 1 check left to you');
});

test('nothing is said when the agents proved it all', () => {
  const deliveries = [delivery(0, [])];
  assert.equal(checksLeft(deliveries), '');
  assert.doesNotMatch(lotDoneMail(lot, deliveries, 'main') + requestDoneBody({ baseRef: 'main', lots: [{ name: 'lot-1', deliveries }] }), /by hand|checks above/);
});
