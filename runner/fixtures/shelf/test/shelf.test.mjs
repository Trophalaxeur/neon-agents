import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseShelf, unreadFirst } from '../src/shelf.ts';

const books = [{ title: 'Read', pages: 100, finishedOn: '2026-11-02' }, { title: 'Unread', pages: 200 }];

test('a shelf file is a list of books', () => {
  assert.deepEqual(parseShelf(JSON.stringify(books)), books);
});

test('unread books come first', () => {
  assert.deepEqual(unreadFirst(books).map((book) => book.title), ['Unread', 'Read']);
});
