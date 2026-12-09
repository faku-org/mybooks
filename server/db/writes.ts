// The only write path for pipeline data. Every span is re-checked against the
// stored chapter text here, so `verified = 1` is earned, not asserted.

import type { Database } from 'bun:sqlite'
import { fold } from '../domain/normalize'
import { ulid } from '../lib/id'

export type EntityKind = 'person' | 'place' | 'org' | 'object' | 'concept'
export type FactKind = 'attribute' | 'action' | 'relation'

export class UnverifiedSpanError extends Error {
  constructor(surface: string, start: number, end: number) {
    super(`span [${start},${end}) does not contain "${surface}"`)
  }
}

function chapterText(db: Database, chapterId: string): string {
  const row = db
    .query<{ text: string }, [string]>('SELECT text FROM chapter WHERE id = ?')
    .get(chapterId)
  if (!row) throw new Error(`chapter ${chapterId} not found`)
  return row.text
}

function assertSpan(
  db: Database,
  chapterId: string,
  surface: string,
  start: number,
  end: number,
) {
  const text = chapterText(db, chapterId)
  const ok =
    start >= 0 &&
    end <= text.length &&
    end > start &&
    fold(text.slice(start, end)) === fold(surface) &&
    fold(surface).length > 0
  if (!ok) throw new UnverifiedSpanError(surface, start, end)
}

export function insertBook(
  db: Database,
  b: { slug: string; title: string; author: string | null; sha256: string },
): string {
  const id = ulid()
  db.query(
    `INSERT INTO book (id, slug, title, author, epub_sha256, created_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
  ).run(id, b.slug, b.title, b.author, b.sha256, Date.now())
  return id
}

export interface ChapterInput {
  ord: number
  idx: number | null
  title: string | null
  text: string
}

export function insertChapters(
  db: Database,
  bookId: string,
  chapters: ChapterInput[],
): void {
  const stmt = db.query(
    `INSERT INTO chapter (id, book_id, ord, idx, kind, title, text, token_count)
     VALUES (?, ?, ?, ?, ?, ?, ?, NULL)`,
  )
  db.transaction(() => {
    for (const c of chapters) {
      stmt.run(
        ulid(),
        bookId,
        c.ord,
        c.idx,
        c.idx === null ? 'skip' : 'body',
        c.title,
        c.text,
      )
    }
  })()
}

export interface MentionInput {
  chapterId: string
  surface: string
  start: number
  end: number
  confidence?: number | null
}

export function addMention(
  db: Database,
  entityId: string,
  m: MentionInput,
): string {
  assertSpan(db, m.chapterId, m.surface, m.start, m.end)
  const existing = db
    .query<{ id: string }, [string, number, string]>(
      `SELECT id FROM mention
       WHERE chapter_id = ? AND start_offset = ? AND surface = ?`,
    )
    .get(m.chapterId, m.start, m.surface)
  if (existing) return existing.id
  const id = ulid()
  db.query(
    `INSERT INTO mention (id, entity_id, chapter_id, surface, start_offset,
       end_offset, verified, confidence)
     VALUES (?, ?, ?, ?, ?, ?, 1, ?)`,
  ).run(
    id,
    entityId,
    m.chapterId,
    m.surface,
    m.start,
    m.end,
    m.confidence ?? null,
  )
  return id
}

/** An entity exists only together with its first verified mention. */
export function createEntity(
  db: Database,
  e: {
    bookId: string
    kind: EntityKind
    chapterIdx: number
    mention: MentionInput
    unresolved?: boolean
    potentialMatchId?: string | null
  },
): { entityId: string; mentionId: string } {
  return db.transaction(() => {
    const entityId = ulid()
    db.query(
      `INSERT INTO entity (id, book_id, kind, first_seen_chapter, unresolved,
         potential_match_id)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).run(
      entityId,
      e.bookId,
      e.kind,
      e.chapterIdx,
      e.unresolved ? 1 : 0,
      e.potentialMatchId ?? null,
    )
    const mentionId = addMention(db, entityId, e.mention)
    return { entityId, mentionId }
  })()
}

/** The name must be the surface of a verified mention of the same entity. */
export function addName(
  db: Database,
  n: { entityId: string; mentionId: string; chapterIdx: number },
): void {
  const m = db
    .query<{ surface: string; entity_id: string }, [string]>(
      'SELECT surface, entity_id FROM mention WHERE id = ?',
    )
    .get(n.mentionId)
  if (!m || m.entity_id !== n.entityId) {
    throw new Error(`mention ${n.mentionId} is not of entity ${n.entityId}`)
  }
  db.query(
    `INSERT OR IGNORE INTO entity_name (id, entity_id, name, revealed_chapter,
       mention_id)
     VALUES (?, ?, ?, ?, ?)`,
  ).run(ulid(), n.entityId, m.surface, n.chapterIdx, n.mentionId)
}

export function addLink(
  db: Database,
  l: { fromId: string; toId: string; chapterIdx: number },
): void {
  db.query(
    `INSERT OR IGNORE INTO entity_link (from_id, to_id, chapter_idx)
     VALUES (?, ?, ?)`,
  ).run(l.fromId, l.toId, l.chapterIdx)
}

export function setEntitySummary(
  db: Database,
  s: { entityId: string; chapterIdx: number; summary: string },
): void {
  db.query(
    `INSERT INTO entity_summary (entity_id, chapter_idx, summary)
     VALUES (?, ?, ?)
     ON CONFLICT (entity_id, chapter_idx) DO UPDATE SET summary = excluded.summary`,
  ).run(s.entityId, s.chapterIdx, s.summary)
}

export function setChapterSummary(
  db: Database,
  chapterId: string,
  summary: string,
): void {
  db.query(
    `INSERT INTO chapter_summary (chapter_id, summary) VALUES (?, ?)
     ON CONFLICT (chapter_id) DO UPDATE SET summary = excluded.summary`,
  ).run(chapterId, summary)
}

export interface FactInput {
  bookId: string
  entityId: string
  chapterId: string
  kind: FactKind
  predicate: string
  objectEntityId?: string | null
  value?: string | null
  quote: string
  start: number
  end: number
  spoilerScore?: number
  needsReview?: boolean
}

export function addFact(db: Database, f: FactInput): string {
  assertSpan(db, f.chapterId, f.quote, f.start, f.end)
  const id = ulid()
  db.query(
    `INSERT INTO fact (id, book_id, entity_id, chapter_id, kind, predicate,
       object_entity_id, value, quote, start_offset, end_offset, verified,
       spoiler_score, needs_review)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
  ).run(
    id,
    f.bookId,
    f.entityId,
    f.chapterId,
    f.kind,
    f.predicate,
    f.objectEntityId ?? null,
    f.value ?? null,
    f.quote,
    f.start,
    f.end,
    f.spoilerScore ?? 0,
    f.needsReview ? 1 : 0,
  )
  return id
}

export function markProcessed(db: Database, chapterId: string): void {
  db.query('UPDATE chapter SET processed_at = ? WHERE id = ?').run(
    Date.now(),
    chapterId,
  )
}

// --- rebuild support: delete pipeline data revealed at chapters >= fromIdx.
// Annotations are never touched here (their entity FK settles to NULL when an
// entity goes away; the reader's own rows stay).

export function deleteFactsFrom(
  db: Database,
  bookId: string,
  fromIdx: number,
): void {
  db.query(
    `DELETE FROM fact
     WHERE book_id = ?
       AND chapter_id IN (
         SELECT id FROM chapter WHERE book_id = ? AND idx >= ?
       )`,
  ).run(bookId, bookId, fromIdx)
}

export function deleteMentionsFrom(
  db: Database,
  bookId: string,
  fromIdx: number,
): void {
  db.query(
    `DELETE FROM mention
     WHERE chapter_id IN (
       SELECT id FROM chapter WHERE book_id = ? AND idx >= ?
     )`,
  ).run(bookId, fromIdx)
}

export function deleteEntitySummariesFrom(
  db: Database,
  bookId: string,
  fromIdx: number,
): void {
  db.query(
    `DELETE FROM entity_summary
     WHERE chapter_idx >= ?
       AND entity_id IN (SELECT id FROM entity WHERE book_id = ?)`,
  ).run(fromIdx, bookId)
}

export function deleteEntityLinksFrom(
  db: Database,
  bookId: string,
  fromIdx: number,
): void {
  db.query(
    `DELETE FROM entity_link
     WHERE chapter_idx >= ?
       AND from_id IN (SELECT id FROM entity WHERE book_id = ?)`,
  ).run(fromIdx, bookId)
}

export function deleteEntityNamesRevealedFrom(
  db: Database,
  bookId: string,
  fromIdx: number,
): void {
  db.query(
    `DELETE FROM entity_name
     WHERE revealed_chapter >= ?
       AND entity_id IN (SELECT id FROM entity WHERE book_id = ?)`,
  ).run(fromIdx, bookId)
}

export function deleteChapterSummariesFrom(
  db: Database,
  bookId: string,
  fromIdx: number,
): void {
  db.query(
    `DELETE FROM chapter_summary
     WHERE chapter_id IN (
       SELECT id FROM chapter WHERE book_id = ? AND idx >= ?
     )`,
  ).run(bookId, fromIdx)
}

/** Entities first seen at >= fromIdx go away (their rows cascade below them). */
export function deleteEntitiesFirstSeenFrom(
  db: Database,
  bookId: string,
  fromIdx: number,
): void {
  db.query(
    `DELETE FROM entity WHERE book_id = ? AND first_seen_chapter >= ?`,
  ).run(bookId, fromIdx)
}

export function resetProcessedFrom(
  db: Database,
  bookId: string,
  fromIdx: number,
): void {
  db.query(
    `UPDATE chapter SET processed_at = NULL
     WHERE book_id = ? AND idx >= ?`,
  ).run(bookId, fromIdx)
}

/** Wipe every pipeline row revealed at chapters >= fromIdx, in FK-safe order. */
export function deletePipelineFrom(
  db: Database,
  bookId: string,
  fromIdx: number,
): void {
  db.transaction(() => {
    deleteFactsFrom(db, bookId, fromIdx)
    deleteEntitySummariesFrom(db, bookId, fromIdx)
    deleteEntityLinksFrom(db, bookId, fromIdx)
    deleteEntityNamesRevealedFrom(db, bookId, fromIdx)
    deleteChapterSummariesFrom(db, bookId, fromIdx)
    deleteMentionsFrom(db, bookId, fromIdx)
    deleteEntitiesFirstSeenFrom(db, bookId, fromIdx)
    resetProcessedFrom(db, bookId, fromIdx)
  })()
}
