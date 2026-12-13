// Stage 3 — compression. One chapter summary plus fresh per-entity summaries,
// built only from this chapter's verified facts/mentions and prior summaries.
// The 60-word entity cap is enforced in code, at a word boundary.

import type { Database } from 'bun:sqlite'
import { Type, type Static } from 'typebox'
import { Value } from 'typebox/value'
import type { LlmTransport } from '../llm/client'
import { chatJson, LlmError } from '../llm/client'
import {
  entityContextAt,
  factsForChapter,
  mentionsForChapter,
} from '../db/eval-queries'
import { chapterByIdx } from '../db/queries'
import { setChapterSummary, setEntitySummary } from '../db/writes'

export const MAX_ENTITY_SUMMARY_WORDS = 60

export const CompressContract = Type.Object({
  chapter_summary: Type.String(),
  entities: Type.Array(
    Type.Object({ id: Type.String(), summary: Type.String() }),
  ),
})
export type CompressContract = Static<typeof CompressContract>

export interface EntitySummaryResult {
  id: string
  summary: string
  truncated: boolean
}

export interface CompressResult {
  chapterIdx: number
  chapterSummary: string
  entitySummaries: EntitySummaryResult[]
}

/** Slice `text` down to `maxWords` words at a word boundary. */
export function enforceWordLimit(
  text: string,
  maxWords: number = MAX_ENTITY_SUMMARY_WORDS,
): { text: string; truncated: boolean } {
  const words = text
    .trim()
    .split(/\s+/)
    .filter((w) => w.length > 0)
  if (words.length <= maxWords) return { text: text.trim(), truncated: false }
  return { text: words.slice(0, maxWords).join(' '), truncated: true }
}

const SYSTEM_PROMPT = [
  '[stage3-compress]',
  'Sos la etapa 3 de compresión de mybooks. Recibís los hechos y menciones verificadas de este capítulo y los resúmenes previos de las entidades que cambiaron.',
  'Devolvé SOLO un objeto JSON: {"chapter_summary":string,"entities":[{"id":string,"summary":string}]}',
  'chapter_summary: una o dos frases objetivas de lo que pasa en el capítulo, sin interpretación.',
  'entities: un resumen actualizado por entidad cambiada, fusionando el resumen previo con lo nuevo de este capítulo. Máximo 60 palabras por entidad. Usá solo los ids recibidos.',
].join('\n')

export async function compressChapter(
  transport: LlmTransport,
  db: Database,
  bookId: string,
  chapterIdx: number,
  changedEntityIds: string[],
): Promise<CompressResult> {
  const chapter = chapterByIdx(db, bookId, chapterIdx)
  if (!chapter)
    throw new Error(`chapter ${chapterIdx} not found for book ${bookId}`)
  const facts = factsForChapter(db, bookId, chapterIdx)
  const mentions = mentionsForChapter(db, bookId, chapterIdx)
  const entities = changedEntityIds
    .map((id) => entityContextAt(db, bookId, id, chapterIdx))
    .filter((e) => e !== null)
    .map((e) => ({
      id: e.id,
      kind: e.kind,
      names: e.names,
      aliases: e.aliases,
      prior_summary: e.prior_summary,
    }))

  const raw: unknown = await chatJson(transport, {
    messages: [
      { role: 'system', content: SYSTEM_PROMPT },
      {
        role: 'user',
        content: JSON.stringify({
          chapter_idx: chapterIdx,
          facts: facts.map((f) => ({
            id: f.id,
            entity_id: f.entity_id,
            kind: f.kind,
            predicate: f.predicate,
            object_entity_id: f.object_entity_id,
            value: f.value,
            quote: f.quote,
          })),
          mentions: mentions.map((m) => ({
            entity_id: m.entity_id,
            surface: m.surface,
          })),
          entities_changed: entities,
        }),
      },
    ],
    temperature: 0,
    json: true,
  })
  if (!Value.Check(CompressContract, raw)) {
    const err = [...Value.Errors(CompressContract, raw)][0]
    throw new LlmError(`stage3 contract violated: ${err?.message ?? 'invalid'}`)
  }
  const contract = raw as CompressContract

  const wanted = new Set(entities.map((e) => e.id))
  const entitySummaries: EntitySummaryResult[] = []
  for (const e of contract.entities) {
    if (!wanted.has(e.id)) continue
    const limited = enforceWordLimit(e.summary)
    setEntitySummary(db, { entityId: e.id, chapterIdx, summary: limited.text })
    entitySummaries.push({
      id: e.id,
      summary: limited.text,
      truncated: limited.truncated,
    })
  }
  setChapterSummary(db, chapter.id, contract.chapter_summary)
  return {
    chapterIdx,
    chapterSummary: contract.chapter_summary,
    entitySummaries,
  }
}
