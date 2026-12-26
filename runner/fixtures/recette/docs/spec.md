# Shelf specification

Shelf keeps a reading list in a local file.

## Commands

- `shelf add <title>`: adds a book to the list.
- `shelf list`: prints the list. An empty or missing file prints `No books yet.`
- `shelf done <title>`: marks a book as read, with the date in ISO 8601 (`YYYY-MM-DD`).

## Reading statistics

- `shelf stats` prints the number of books read and the number still to read.
