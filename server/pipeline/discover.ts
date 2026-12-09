// Stage 1 — discovery. The model proposes candidates and facts for one
// chapter; the span verifier decides. Anything whose surface or quote does
// not literally occur in the chapter text is dropped here and never written.

import { Type, type Static } from 'typebox'
import { Value } from 'typebox/value'
import { anchor, type Span } from '../domain/verify'
import {
  chatJson,
  estimateTokens,
  LlmError,
  type LlmTransport,
} from '../llm/client'
import type { EntityKind, FactKind } from '../db/writes'

export const CONTEXT_BUDGET_TOKENS = 6000

const EntityKindSchema = Type.Union([
  Type.Literal('person'),
  Type.Literal('place'),
  Type.Literal('org'),
  Type.Literal('object'),
  Type.Literal('concept'),
])
const FactKindSchema = Type.Union([
  Type.Literal('attribute'),
  Type.Literal('action'),
  Type.Literal('relation'),
])

export const DiscoverContract = Type.Object({
  candidates: Type.Array(
    Type.Object({
      surface: Type.String(),
      kind: EntityKindSchema,
      quote: Type.String(),
      declared_name: Type.Union([Type.String(), Type.Null()]),
    }),
  ),
  facts: Type.Array(
    Type.Object({
      subject_surface: Type.String(),
      kind: FactKindSchema,
      predicate: Type.String(),
      object_surface: Type.Union([Type.String(), Type.Null()]),
      value: Type.Union([Type.String(), Type.Null()]),
      quote: Type.String(),
    }),
  ),
})
export type DiscoverContract = Static<typeof DiscoverContract>

/** Compact known-state input; `first_seen` only drives oldest-first shrinking. */
export interface KnownEntityInput {
  id: string
  kind: EntityKind
  names: string[]
  aliases: string[]
  summary: string | null
  first_seen?: number
  unresolved?: boolean
}

export interface KnownEntityPrompt {
  id: string
  kind: EntityKind
  names: string[]
  aliases: string[]
  summary: string | null
}

export interface VerifiedCandidate {
  surface: string
  kind: EntityKind
  quote: string
  surfaceSpan: Span
  quoteSpan: Span
  declared_name: string | null
}

export interface VerifiedFactDraft {
  subject_surface: string
  kind: FactKind
  predicate: string
  object_surface: string | null
  value: string | null
  quote: string
  quoteSpan: Span
}

export interface DiscoverResult {
  candidates: VerifiedCandidate[]
  facts: VerifiedFactDraft[]
  droppedCandidates: number
  droppedFacts: number
  rawCandidates: number
  rawFacts: number
}

function halveAtWordBoundary(s: string): string | null {
  if (s.length <= 1) return null
  const cut = Math.ceil(s.length / 2)
  let head = s.slice(0, cut)
  const lastSpace = head.lastIndexOf(' ')
  if (lastSpace > 0) head = head.slice(0, lastSpace)
  head = head.trim()
  return head.length > 0 ? head : null
}

/**
 * Fit the known list into the hard budget:
 * estimateTokens(JSON of known list) <= 6000 - estimateTokens(chapter).
 * Shrinking order, oldest entities first: halve summaries, then drop aliases
 * one round at a time, then drop whole entities. The chapter is never cut.
 */
export function applyKnownBudget(
  known: KnownEntityInput[],
  chapterText: string,
): { entities: KnownEntityPrompt[]; budgetTokens: number; truncated: boolean } {
  const budgetTokens = Math.max(
    0,
    CONTEXT_BUDGET_TOKENS - estimateTokens(chapterText),
  )
  const entities: KnownEntityPrompt[] = known.map((e) => ({
    id: e.id,
    kind: e.kind,
    names: [...e.names],
    aliases: [...e.aliases],
    summary: e.summary,
  }))
  const seenAt = known.map((e, i) => e.first_seen ?? i)
  const oldestFirst = entities
    .map((_, i) => i)
    .sort((a, b) => (seenAt[a] ?? 0) - (seenAt[b] ?? 0) || a - b)
  const size = () => estimateTokens(JSON.stringify(entities))
  const fits = () => size() <= budgetTokens
  if (fits()) return { entities, budgetTokens, truncated: false }

  // Phase 1: shrink summaries, oldest first, halving each round.
  for (;;) {
    if (fits()) break
    let progressed = false
    for (const i of oldestFirst) {
      if (fits()) break
      const ent = entities[i]
      if (ent && ent.summary) {
        ent.summary = halveAtWordBoundary(ent.summary)
        progressed = true
      }
    }
    if (!progressed) break
  }
  // Phase 2: drop aliases, oldest entities first, one per entity per round.
  for (;;) {
    if (fits()) break
    let progressed = false
    for (const i of oldestFirst) {
      if (fits()) break
      const ent = entities[i]
      if (ent && ent.aliases.length > 0) {
        ent.aliases.pop()
        progressed = true
      }
    }
    if (!progressed) break
  }
  // Phase 3 (last resort): drop whole entities, oldest first.
  const oldestObjects = oldestFirst
    .map((i) => entities[i])
    .filter((e): e is KnownEntityPrompt => e !== undefined)
  for (const ent of oldestObjects) {
    if (fits()) break
    const at = entities.indexOf(ent)
    if (at >= 0) entities.splice(at, 1)
  }
  return { entities, budgetTokens, truncated: true }
}

const SYSTEM_PROMPT = [
  '[stage1-discover]',
  'Sos el extractor de la etapa 1 de mybooks. Lee el capítulo y la lista compacta de entidades ya conocidas.',
  'Devolvé SOLO un objeto JSON con esta forma exacta:',
  '{"candidates":[{"surface":string,"kind":"person"|"place"|"org"|"object"|"concept","quote":string,"declared_name":string|null}],"facts":[{"subject_surface":string,"kind":"attribute"|"action"|"relation","predicate":string,"object_surface":string|null,"value":string|null,"quote":string}]}',
  'Cada surface y cada quote deben ser citas literales y exactas del capítulo (copiadas tal cual, sin corregir).',
  'declared_name: el nombre propio que el texto declara para ese surface en este capítulo, o null si no declara ninguno.',
  'No inventes nombres que no estén en el texto. Si dudás, omití el elemento.',
].join('\n')

export async function discoverChapter(
  transport: LlmTransport,
  chapterText: string,
  knownEntities: KnownEntityInput[],
): Promise<DiscoverResult> {
  const { entities } = applyKnownBudget(knownEntities, chapterText)
  const raw: unknown = await chatJson(transport, {
    messages: [
      { role: 'system', content: SYSTEM_PROMPT },
      {
        role: 'user',
        content: JSON.stringify({
          chapter_text: chapterText,
          known_entities: entities,
        }),
      },
    ],
    temperature: 0,
    json: true,
  })
  if (!Value.Check(DiscoverContract, raw)) {
    const err = [...Value.Errors(DiscoverContract, raw)][0]
    throw new LlmError(`stage1 contract violated: ${err?.message ?? 'invalid'}`)
  }
  const contract = raw as DiscoverContract

  const candidates: VerifiedCandidate[] = []
  let droppedCandidates = 0
  const seenSpans = new Set<string>()
  for (const c of contract.candidates) {
    const a = anchor(c.surface, c.quote, chapterText)
    if (!a.surface || !a.quote) {
      droppedCandidates++
      continue
    }
    const key = `${a.surface.start}:${a.surface.end}:${c.surface}`
    if (seenSpans.has(key)) continue
    seenSpans.add(key)
    candidates.push({
      surface: chapterText.slice(a.surface.start, a.surface.end),
      kind: c.kind,
      quote: chapterText.slice(a.quote.start, a.quote.end),
      surfaceSpan: a.surface,
      quoteSpan: a.quote,
      declared_name: c.declared_name,
    })
  }

  const facts: VerifiedFactDraft[] = []
  let droppedFacts = 0
  for (const f of contract.facts) {
    const a = anchor(f.subject_surface, f.quote, chapterText)
    if (!a.quote) {
      droppedFacts++
      continue
    }
    facts.push({
      subject_surface: f.subject_surface,
      kind: f.kind,
      predicate: f.predicate,
      object_surface: f.object_surface,
      value: f.value,
      quote: chapterText.slice(a.quote.start, a.quote.end),
      quoteSpan: a.quote,
    })
  }

  return {
    candidates,
    facts,
    droppedCandidates,
    droppedFacts,
    rawCandidates: contract.candidates.length,
    rawFacts: contract.facts.length,
  }
}
