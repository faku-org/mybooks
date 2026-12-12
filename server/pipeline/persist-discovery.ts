// F1 write path for stage 1 (ADR 0005). With no resolver yet, every distinct
// verified surface of a chapter becomes its own `unresolved` entity, written
// through writes.ts only. Nothing is merged here, within or across chapters;
// stage 2 expresses identity later as `entity_link`.

import type { Database } from 'bun:sqlite'
import { fold } from '../domain/normalize'
import { legendAt } from '../db/reader-view'
import {
  addFact,
  addMention,
  addName,
  createEntity,
  markProcessed,
} from '../db/writes'
import type { DiscoveryResult, KnownEntity } from './discover'

/** Known entities for the stage 1 prompt: the legend as of chapter N-1. */
export function knownBefore(
  db: Database,
  bookId: string,
  chapter: number,
): KnownEntity[] {
  if (chapter <= 1) return []
  return legendAt(db, bookId, chapter - 1).entities.map((e) => ({
    id: e.id,
    name: e.name,
    aliases: e.aliases,
    summary: e.summary,
  }))
}

export interface PersistReport {
  entities: number
  mentions: number
  facts: number
  /** facts whose subject entity could not be found: should be 0 */
  factsSkipped: number
}

export function persistDiscovery(
  db: Database,
  book: { id: string },
  chapter: { id: string; idx: number },
  result: DiscoveryResult,
): PersistReport {
  return db.transaction((): PersistReport => {
    const bySurface = new Map<string, string>()
    const report: PersistReport = {
      entities: 0,
      mentions: 0,
      facts: 0,
      factsSkipped: 0,
    }
    for (const c of result.candidates) {
      const key = `${c.kind}\t${fold(c.surface)}`
      const mention = {
        chapterId: chapter.id,
        surface: c.surface,
        start: c.surfaceSpan.start,
        end: c.surfaceSpan.end,
      }
      let entityId = bySurface.get(key)
      if (entityId === undefined) {
        const created = createEntity(db, {
          bookId: book.id,
          kind: c.kind,
          chapterIdx: chapter.idx,
          unresolved: true,
          mention,
        })
        entityId = created.entityId
        bySurface.set(key, entityId)
        report.entities++
      } else {
        addMention(db, entityId, mention)
      }
      report.mentions++
      if (c.declaredName && c.declaredNameSpan) {
        const nameMentionId = addMention(db, entityId, {
          chapterId: chapter.id,
          surface: c.declaredName,
          start: c.declaredNameSpan.start,
          end: c.declaredNameSpan.end,
        })
        addName(db, {
          entityId,
          mentionId: nameMentionId,
          chapterIdx: chapter.idx,
        })
      }
    }

    // a fact attaches to the first entity whose surface matches its subject
    const entityOf = new Map<string, string>()
    for (const [key, id] of bySurface) {
      const surface = key.slice(key.indexOf('\t') + 1)
      if (!entityOf.has(surface)) entityOf.set(surface, id)
    }
    for (const f of result.facts) {
      const entityId = entityOf.get(fold(f.subjectSurface))
      if (!entityId) {
        report.factsSkipped++
        continue
      }
      addFact(db, {
        bookId: book.id,
        entityId,
        chapterId: chapter.id,
        kind: f.kind,
        predicate: f.predicate,
        objectEntityId: f.objectSurface
          ? (entityOf.get(fold(f.objectSurface)) ?? null)
          : null,
        value: f.value,
        quote: f.quote,
        start: f.quoteSpan.start,
        end: f.quoteSpan.end,
      })
      report.facts++
    }
    markProcessed(db, chapter.id)
    return report
  })()
}
