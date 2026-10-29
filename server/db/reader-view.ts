// The single spoiler-filtered read path. Everything the reader sees at chapter
// N comes from `visibleAt`, and every query in it is bounded by N.
// scripts/check-reader-queries.ts fails on legend reads anywhere else.

import type { Database } from 'bun:sqlite'
import type { EntityKind, FactKind } from './writes'

interface EntityRow {
  id: string
  kind: EntityKind
  first_seen_chapter: number
  unresolved: number
  potential_match_id: string | null
}
interface LinkRow {
  from_id: string
  to_id: string
}
interface NameRow {
  entity_id: string
  name: string
  revealed_chapter: number
}
interface SummaryRow {
  entity_id: string
  summary: string
}
interface MentionRow {
  entity_id: string
  surface: string
  idx: number
}
interface FactRow {
  id: string
  entity_id: string
  kind: FactKind
  predicate: string
  object_entity_id: string | null
  value: string | null
  quote: string
  idx: number
}

interface Visible {
  entities: EntityRow[]
  links: LinkRow[]
  names: NameRow[]
  summaries: SummaryRow[]
  mentions: MentionRow[]
  facts: FactRow[]
}

const SPOILER_HIDDEN = 3

function visibleAt(db: Database, bookId: string, n: number): Visible {
  const entities = db
    .query<EntityRow, [string, number]>(
      `SELECT id, kind, first_seen_chapter, unresolved, potential_match_id
       FROM entity
       WHERE book_id = ? AND first_seen_chapter <= ?
       ORDER BY first_seen_chapter, id`,
    )
    .all(bookId, n)
  const links = db
    .query<LinkRow, [string, number]>(
      `SELECT l.from_id, l.to_id FROM entity_link l
       JOIN entity e ON e.id = l.from_id
       WHERE e.book_id = ? AND l.chapter_idx <= ?`,
    )
    .all(bookId, n)
  const names = db
    .query<NameRow, [string, number]>(
      `SELECT en.entity_id, en.name, en.revealed_chapter FROM entity_name en
       JOIN entity e ON e.id = en.entity_id
       WHERE e.book_id = ? AND en.revealed_chapter <= ?
       ORDER BY en.revealed_chapter, en.id`,
    )
    .all(bookId, n)
  const summaries = db
    .query<SummaryRow, [string, number, number]>(
      `SELECT s.entity_id, s.summary FROM entity_summary s
       JOIN entity e ON e.id = s.entity_id
       WHERE e.book_id = ? AND s.chapter_idx = (
         SELECT MAX(s2.chapter_idx) FROM entity_summary s2
         WHERE s2.entity_id = s.entity_id AND s2.chapter_idx <= ?
       ) AND s.chapter_idx <= ?`,
    )
    .all(bookId, n, n)
  const mentions = db
    .query<MentionRow, [string, number]>(
      `SELECT m.entity_id, m.surface, c.idx FROM mention m
       JOIN chapter c ON c.id = m.chapter_id
       WHERE c.book_id = ? AND c.idx <= ?
       ORDER BY c.idx, m.start_offset`,
    )
    .all(bookId, n)
  const facts = db
    .query<FactRow, [string, number, number]>(
      `SELECT f.id, f.entity_id, f.kind, f.predicate, f.object_entity_id,
         f.value, f.quote, c.idx
       FROM fact f JOIN chapter c ON c.id = f.chapter_id
       WHERE f.book_id = ? AND c.idx <= ? AND f.status = 'canon'
         AND f.spoiler_score < ?
       ORDER BY c.idx, f.start_offset`,
    )
    .all(bookId, n, SPOILER_HIDDEN)
  return { entities, links, names, summaries, mentions, facts }
}

export interface LegendFact {
  kind: FactKind
  predicate: string
  value: string | null
  object: string | null
  quote: string
  chapter: number
}

export interface LegendEntity {
  id: string
  kind: EntityKind
  name: string | null
  aliases: string[]
  unresolved: boolean
  potential_match: string | null
  first_seen: number
  last_seen: number
  summary: string | null
  facts: LegendFact[]
}

export interface Legend {
  chapter: number
  entities: LegendEntity[]
}

export function legendAt(db: Database, bookId: string, n: number): Legend {
  const v = visibleAt(db, bookId, n)
  const visibleIds = new Set(v.entities.map((e) => e.id))

  const next = new Map<string, string>()
  for (const l of v.links) {
    if (visibleIds.has(l.from_id) && visibleIds.has(l.to_id)) {
      next.set(l.from_id, l.to_id)
    }
  }
  const root = (id: string): string => {
    const seen = new Set<string>()
    let cur = id
    while (next.has(cur) && !seen.has(cur)) {
      seen.add(cur)
      cur = next.get(cur) ?? cur
    }
    return cur
  }

  const out = new Map<string, LegendEntity>()
  for (const e of v.entities) {
    const r = root(e.id)
    if (r !== e.id) continue
    out.set(e.id, {
      id: e.id,
      kind: e.kind,
      name: null,
      aliases: [],
      unresolved: e.unresolved === 1,
      potential_match:
        e.potential_match_id && visibleIds.has(e.potential_match_id)
          ? root(e.potential_match_id)
          : null,
      first_seen: e.first_seen_chapter,
      last_seen: e.first_seen_chapter,
      summary: null,
      facts: [],
    })
  }
  // an epithet linked into a named entity carries its earlier first_seen
  for (const e of v.entities) {
    const r = root(e.id)
    const target = out.get(r)
    if (r !== e.id && target) {
      target.first_seen = Math.min(target.first_seen, e.first_seen_chapter)
    }
  }

  for (const nm of v.names) {
    const target = out.get(root(nm.entity_id))
    if (target) target.name = nm.name
  }
  for (const s of v.summaries) {
    const target = out.get(s.entity_id)
    if (target) target.summary = s.summary
  }
  // mentions arrive in reading order: the first one fixes the legend order
  const appearance = new Map<string, number>()
  for (const m of v.mentions) {
    const target = out.get(root(m.entity_id))
    if (!target) continue
    if (!appearance.has(target.id)) appearance.set(target.id, appearance.size)
    if (!target.aliases.includes(m.surface)) target.aliases.push(m.surface)
    target.last_seen = Math.max(target.last_seen, m.idx)
  }
  for (const f of v.facts) {
    const target = out.get(root(f.entity_id))
    if (!target) continue
    const obj =
      f.object_entity_id && visibleIds.has(f.object_entity_id)
        ? root(f.object_entity_id)
        : null
    target.facts.push({
      kind: f.kind,
      predicate: f.predicate,
      value: f.value,
      object: obj,
      quote: f.quote,
      chapter: f.idx,
    })
  }
  for (const e of out.values()) {
    if (e.name) e.aliases = e.aliases.filter((a) => a !== e.name)
  }

  const order = (e: LegendEntity) => appearance.get(e.id) ?? Infinity
  return {
    chapter: n,
    entities: [...out.values()].sort((a, b) => order(a) - order(b)),
  }
}
