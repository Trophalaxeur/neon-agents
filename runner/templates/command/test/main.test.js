import assert from 'node:assert/strict';
import { test } from 'node:test';
import { run } from '../src/main.js';

test('the usage is one option away, and a wrong argument fails', () => {
  assert.equal(run(['--help']).code, 0);
  assert.match(run(['--help']).output, /^Usage: /);
  assert.equal(run(['nonsense']).code, 2);
});
