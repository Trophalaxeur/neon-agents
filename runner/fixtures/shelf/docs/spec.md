# Shelf specification

Shelf keeps a reading list in `shelf.json`: one entry per book with a title, a page count and the date it was
finished, if any. A missing or empty file is an empty reading list.

## Commands

- `shelf add <title> --pages <n>` adds a book.
- `shelf done <title>` marks a book as read today.
- `shelf list` prints the books, unread first.
- `shelf stats` prints the reading statistics.

## Statistics

- Books read per calendar year.
- Average page count of the books read.
- Statistics ignore books that are not read yet.
