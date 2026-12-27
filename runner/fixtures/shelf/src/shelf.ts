export interface Book {
  title: string;
  pages: number;
  finishedOn?: string;
}

export function parseShelf(text: string): Book[] {
  return JSON.parse(text) as Book[];
}

export function unreadFirst(books: Book[]): Book[] {
  return [...books].sort((left, right) => Number(Boolean(left.finishedOn)) - Number(Boolean(right.finishedOn)));
}
