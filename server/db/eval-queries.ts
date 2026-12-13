// Canon reads for pipeline context building and eval. Allowlisted by
// scripts/check-reader-queries.ts. Every query here is bounded by a chapter
// index: context for chapter N reads only what was revealed before N (or, for
// stage 3, at most chapter N itself after resolution).

import type { Database } from 'bun:sqlite'
import type { EntityKind, FactKind } from './writes'

export interface KnownEntity {
  id: string
  kind: EntityKind
  names: string[]
  aliases: string[]
  summary: string | null
  first_seen: number
  unresolved: boolean
}

interface EntityRow {
  id: string
  kind: EntityKind
  first_seen_chapter: number
  unresolved: number
}
interface NameRow {
  entity_id: string
  name: string
}
interface SummaryRow {
  entity_id: string
  summary: string
}
interface MentionRow {
  entity_id: string
  surface: string
}

/** Compact known-state strictly before `beforeIdx` (names, aliases, summaries). */
export function knownEntitiesBefore(
  db: Database,
  bookId: string,
  beforeIdx: number,
): KnownEntity[] {
  const entities = db
    .query<EntityRow, [string, number]>(
      `SELECT id, kind, first_seen_chapter, unresolved
       FROM entity
       WHERE book_id = ? AND first_seen_chapter < ?
       ORDER BY first_seen_chapter, id`,
    )
    .all(bookId, beforeIdx)
  if (entities.length === 0) return []

  const names = db
    .query<NameRow, [string, number]>(
      `SELECT en.entity_id, en.name FROM entity_name en
       JOIN entity e ON e.id = en.entity_id
       WHERE e.book_id = ? AND en.revealed_chapter < ?
       ORDER BY en.revealed_chapter, en.id`,
    )
    .all(bookId, beforeIdx)
  const summaries = db
    .query<SummaryRow, [string, number, number]>(
      `SELECT s.entity_id, s.summary FROM entity_summary s
       JOIN entity e ON e.id = s.entity_id
       WHERE e.book_id = ? AND s.chapter_idx < ? AND s.chapter_idx = (
         SELECT MAX(s2.chapter_idx) FROM entity_summary s2
         WHERE s2.entity_id = s.entity_id AND s2.chapter_idx < ?
       )`,
    )
    .all(bookId, beforeIdx, beforeIdx)
  const mentions = db
    .query<MentionRow, [string, number]>(
      `SELECT m.entity_id, m.surface FROM mention m
       JOIN chapter c ON c.id = m.chapter_id
       WHERE c.book_id = ? AND c.idx < ?
       ORDER BY c.idx, m.start_offset`,
    )
    .all(bookId, beforeIdx)

  const byId = new Map<string, KnownEntity>()
  for (const e of entities) {
    byId.set(e.id, {
      id: e.id,
      kind: e.kind,
      names: [],
      aliases: [],
      summary: null,
      first_seen: e.first_seen_chapter,
      unresolved: e.unresolved === 1,
    })
  }
  for (const n of names) {
    const ent = byId.get(n.entity_id)
    if (ent && !ent.names.includes(n.name)) ent.names.push(n.name)
  }
  for (const s of summaries) {
    const ent = byId.get(s.entity_id)
    if (ent) ent.summary = s.summary
  }
  for (const m of mentions) {
    const ent = byId.get(m.entity_id)
    if (ent && !ent.aliases.includes(m.surface)) ent.aliases.push(m.surface)
  }
  return [...byId.values()]
}

export interface ChapterFactRow {
  id: string
  entity_id: string
  kind: FactKind
  predicate: string
  object_entity_id: string | null
  value: string | null
  quote: string
  chapter_idx: number
}

/** Facts revealed in exactly `idx` (stage 3 runs after stage 2 for that chapter). */
export function factsForChapter(
  db: Database,
  bookId: string,
  idx: number,
): ChapterFactRow[] {
  return db
    .query<ChapterFactRow, [string, number]>(
      `SELECT f.id, f.entity_id, f.kind, f.predicate, f.object_entity_id,
         f.value, f.quote, c.idx AS chapter_idx
       FROM fact f JOIN chapter c ON c.id = f.chapter_id
       WHERE f.book_id = ? AND c.idx = ?
       ORDER BY f.start_offset, f.id`,
    )
    .all(bookId, idx)
}

export interface ChapterMentionRow {
  entity_id: string
  surface: string
  chapter_idx: number
}

export function mentionsForChapter(
  db: Database,
  bookId: string,
  idx: number,
): ChapterMentionRow[] {
  return db
    .query<ChapterMentionRow, [string, number]>(
      `SELECT m.entity_id, m.surface, c.idx AS chapter_idx
       FROM mention m JOIN chapter c ON c.id = m.chapter_id
       WHERE c.book_id = ? AND c.idx = ?
       ORDER BY m.start_offset, m.id`,
    )
    .all(bookId, idx)
}

export interface EntityContext {
  id: string
  kind: EntityKind
  names: string[]
  aliases: string[]
  /** Latest summary strictly before `idx` (the prior state stage 3 extends). */
  prior_summary: string | null
  first_seen: number
  unresolved: boolean
}

/** Names/aliases as of `idx` inclusive; summary is the latest one before `idx`. */
export function entityContextAt(
  db: Database,
  bookId: string,
  entityId: string,
  idx: number,
): EntityContext | null {
  const e = db
    .query<EntityRow, [string, string, number]>(
      `SELECT id, kind, first_seen_chapter, unresolved
       FROM entity
       WHERE book_id = ? AND id = ? AND first_seen_chapter <= ?`,
    )
    .get(bookId, entityId, idx)
  if (!e) return null
  const names = db
    .query<NameRow, [string, number]>(
      `SELECT entity_id, name FROM entity_name
       WHERE entity_id = ? AND revealed_chapter <= ?
       ORDER BY revealed_chapter, id`,
    )
    .all(entityId, idx)
  const aliases: string[] = []
  const mentionRows = db
    .query<MentionRow, [string, string, number]>(
      `SELECT m.entity_id, m.surface FROM mention m
       JOIN chapter c ON c.id = m.chapter_id
       WHERE c.book_id = ? AND m.entity_id = ? AND c.idx <= ?
       ORDER BY c.idx, m.start_offset`,
    )
    .all(bookId, entityId, idx)
  for (const m of mentionRows) {
    if (!aliases.includes(m.surface)) aliases.push(m.surface)
  }
  const summaryRow = db
    .query<SummaryRow, [string, number]>(
      `SELECT entity_id, summary FROM entity_summary
       WHERE entity_id = ? AND chapter_idx < ?
       ORDER BY chapter_idx DESC LIMIT 1`,
    )
    .get(entityId, idx)
  return {
    id: e.id,
    kind: e.kind,
    names: [...new Set(names.map((n) => n.name))],
    aliases,
    prior_summary: summaryRow?.summary ?? null,
    first_seen: e.first_seen_chapter,
    unresolved: e.unresolved === 1,
  }
}

export interface FactCounts {
  total: number
  verified: number
}

/** Fact counts revealed at chapters <= `idx` (every stored fact is verified). */
export function countFactsUpTo(
  db: Database,
  bookId: string,
  idx: number,
): FactCounts {
  const row = db
    .query<{ total: number; verified: number }, [string, number]>(
      `SELECT COUNT(*) AS total, COALESCE(SUM(f.verified), 0) AS verified
       FROM fact f JOIN chapter c ON c.id = f.chapter_id
       WHERE f.book_id = ? AND c.idx <= ?`,
    )
    .get(bookId, idx)
  return { total: row?.total ?? 0, verified: row?.verified ?? 0 }
}
