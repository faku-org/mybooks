// Reads of books and chapters (no canon data: that goes through reader-view).

import type { Database } from 'bun:sqlite'

export interface BookRow {
  id: string
  slug: string
  title: string
  author: string | null
}

export interface ChapterRow {
  id: string
  ord: number
  idx: number | null
  title: string | null
  text: string
  processed_at: number | null
}

export function bookBySlug(db: Database, slug: string): BookRow | null {
  return db
    .query<BookRow, [string]>(
      'SELECT id, slug, title, author FROM book WHERE slug = ?',
    )
    .get(slug)
}

export function listChapters(db: Database, bookId: string): ChapterRow[] {
  return db
    .query<ChapterRow, [string]>(
      `SELECT id, ord, idx, title, text, processed_at FROM chapter
       WHERE book_id = ? ORDER BY ord`,
    )
    .all(bookId)
}

export function chapterByIdx(
  db: Database,
  bookId: string,
  idx: number,
): ChapterRow | null {
  return db
    .query<ChapterRow, [string, number]>(
      `SELECT id, ord, idx, title, text, processed_at FROM chapter
       WHERE book_id = ? AND idx = ?`,
    )
    .get(bookId, idx)
}
