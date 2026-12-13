// Stage 2 — resolution and relevance. Separate module, separate contract
// from stage 1. The model scores a closed set of ids per candidate; the
// margin / no-merge rules run here in code, never in the prompt.

import type { Database } from 'bun:sqlite'
import { Type, type Static } from 'typebox'
import { Value } from 'typebox/value'
import { fold } from '../domain/normalize'
import { chatJson, type LlmTransport } from '../llm/client'
import type { KnownEntity } from '../db/eval-queries'
import {
  addFact,
  addLink,
  addMention,
  addName,
  createEntity,
  type FactKind,
} from '../db/writes'
import type { DiscoverResult, VerifiedCandidate } from './discover'

export const RESOLUTION_MARGIN = 0.15
/** Facts scoring below this novelty are noise ("respiró, caminó, miró"). */
export const NOVELTY_THRESHOLD = 0.34

export const ResolveContract = Type.Object({
  scores: Type.Record(Type.String(), Type.Number()),
  novelty: Type.Number({ minimum: 0, maximum: 1 }),
  spoiler: Type.Integer({ minimum: 0, maximum: 3 }),
})
export type ResolveContract = Static<typeof ResolveContract>

export type ResolutionDecision =
  | {
      action: 'link'
      entityId: string
      topScore: number
      secondScore: number
      margin: number
    }
  | {
      action: 'new'
      potentialMatchId: string | null
      topScore: number
      secondScore: number
      margin: number
    }

/**
 * Pure decision rule over a closed set of scores ('none' is always an option):
 * - 'none' on top, or top-vs-second gap below `margin`  => NEW entity.
 *   The potential match is the best named id when there is no clear winner.
 * - a named id on top by at least `margin`               => link to it.
 */
export function decideResolution(
  scores: Record<string, number>,
  margin: number = RESOLUTION_MARGIN,
): ResolutionDecision {
  const entries = Object.entries(scores)
    .filter(([, v]) => Number.isFinite(v))
    .map(([id, score]) => ({ id, score }))
  if (!entries.some((e) => e.id === 'none'))
    entries.push({ id: 'none', score: 0 })
  entries.sort(
    (a, b) =>
      b.score - a.score ||
      (a.id === 'none' ? 1 : 0) - (b.id === 'none' ? 1 : 0) ||
      (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
  )
  const top = entries[0] as { id: string; score: number }
  const second = entries[1] as { id: string; score: number } | undefined
  const gap = second ? top.score - second.score : Number.POSITIVE_INFINITY
  if (top.id === 'none') {
    const potential =
      gap < margin && second && second.id !== 'none' ? second.id : null
    return {
      action: 'new',
      potentialMatchId: potential,
      topScore: top.score,
      secondScore: second?.score ?? 0,
      margin: gap,
    }
  }
  if (gap < margin) {
    return {
      action: 'new',
      potentialMatchId: top.id,
      topScore: top.score,
      secondScore: second?.score ?? 0,
      margin: gap,
    }
  }
  return {
    action: 'link',
    entityId: top.id,
    topScore: top.score,
    secondScore: second?.score ?? 0,
    margin: gap,
  }
}

const ARTICLES = /^(el|la|los|las|un|una|unos|unas)\b/i
const CAPITALIZED = /^[\p{Lu}]/u

/**
 * A proper name for addName purposes: the declared name is the mention
 * surface itself, it is capitalized, and it does not open with an article
 * (an epithet like "el hombre del abrigo gris" is not a name).
 */
export function isProperNameSurface(
  surface: string,
  declaredName: string | null | undefined,
): boolean {
  if (!declaredName) return false
  if (fold(declaredName) !== fold(surface)) return false
  const s = surface.trim()
  if (s.length === 0 || ARTICLES.test(s)) return false
  return CAPITALIZED.test(s)
}

export type ResolutionAction =
  | 'new'
  | 'link'
  | 'link-unresolved'
  | 'reuse-unresolved'

export interface CandidateResolution {
  candidate: VerifiedCandidate
  entityId: string
  action: ResolutionAction
  potentialMatchId: string | null
}

export interface ResolveResult {
  resolutions: CandidateResolution[]
  factsWritten: number
  factsSkippedNovelty: number
  factsSkippedUnresolvable: number
}

export interface ResolveArgs {
  db: Database
  bookId: string
  chapterId: string
  chapterIdx: number
  discovered: DiscoverResult
  known: KnownEntity[]
  transport: LlmTransport
}

const SYSTEM_PROMPT = [
  '[stage2-resolve]',
  'Sos la etapa 2 de resolución de mybooks. Para cada consulta recibís un conjunto cerrado de opciones.',
  'Devolvé SOLO un objeto JSON: {"scores":{<id>:number,...,"none":number},"novelty":number,"spoiler":number}',
  'scores: puntaje por cada id recibido y por "none" (ninguna). novelty: 0..1, cuánto aporta de nuevo el candidato o hecho. spoiler: 0..3, cuánto revela de trama futura.',
  'No inventes ids fuera del conjunto cerrado. Si no estás seguro, repartí puntajes bajos y altos para "none".',
].join('\n')

async function askResolve(
  transport: LlmTransport,
  payload: Record<string, unknown>,
): Promise<ResolveContract> {
  const raw: unknown = await chatJson(transport, {
    messages: [
      { role: 'system', content: SYSTEM_PROMPT },
      { role: 'user', content: JSON.stringify(payload) },
    ],
    temperature: 0,
    json: true,
  })
  if (Value.Check(ResolveContract, raw)) return raw as ResolveContract
  // Invalid answer: safest outcome is a brand-new unresolved entity / a fact
  // kept with no spoiler marks. Never guess a merge on broken output.
  return { scores: { none: 1 }, novelty: 1, spoiler: 0 }
}

interface MentionSpan {
  chapterId: string
  surface: string
  start: number
  end: number
}

function spanOf(chapterId: string, c: VerifiedCandidate): MentionSpan {
  return {
    chapterId,
    surface: c.surface,
    start: c.surfaceSpan.start,
    end: c.surfaceSpan.end,
  }
}

/**
 * Resolve every verified candidate of the chapter against the known state,
 * write mentions/names/links/facts through writes.ts, and score each fact.
 * The closed set seen by the model grows within the chapter: an entity
 * created moments earlier in the same chapter is already an option.
 */
export async function resolveDiscoveries(
  args: ResolveArgs,
): Promise<ResolveResult> {
  const { db, bookId, chapterId, chapterIdx, discovered, transport } = args
  // Mutable working state: prior known entities, extended during this chapter.
  const state: KnownEntity[] = args.known.map((e) => ({
    ...e,
    names: [...e.names],
    aliases: [...e.aliases],
  }))
  const byId = new Map(state.map((e) => [e.id, e]))
  const thisBySurface = new Map<string, string>()
  const thisByDeclared = new Map<string, string>()

  const registerKnown = (r: CandidateResolution) => {
    const c = r.candidate
    const existing = byId.get(r.entityId)
    if (existing) {
      if (!existing.aliases.includes(c.surface))
        existing.aliases.push(c.surface)
      if (
        isProperNameSurface(c.surface, c.declared_name) &&
        !existing.names.includes(c.surface)
      ) {
        existing.names.push(c.surface)
      }
    } else {
      const fresh: KnownEntity = {
        id: r.entityId,
        kind: c.kind,
        names: isProperNameSurface(c.surface, c.declared_name)
          ? [c.surface]
          : [],
        aliases: [c.surface],
        summary: null,
        first_seen: chapterIdx,
        unresolved: r.action === 'new',
      }
      state.push(fresh)
      byId.set(fresh.id, fresh)
    }
    thisBySurface.set(fold(c.surface), r.entityId)
    if (c.declared_name) thisByDeclared.set(fold(c.declared_name), r.entityId)
  }

  const resolutions: CandidateResolution[] = []
  for (const candidate of discovered.candidates) {
    const surfaceKey = fold(candidate.surface)
    const declaredKey = candidate.declared_name
      ? fold(candidate.declared_name)
      : null
    const reusedThisChapter =
      thisBySurface.get(surfaceKey) ??
      (declaredKey &&
      isProperNameSurface(candidate.surface, candidate.declared_name)
        ? thisByDeclared.get(declaredKey)
        : undefined)
    if (reusedThisChapter) {
      addMention(db, reusedThisChapter, spanOf(chapterId, candidate))
      const r: CandidateResolution = {
        candidate,
        entityId: reusedThisChapter,
        action: 'link',
        potentialMatchId: null,
      }
      resolutions.push(r)
      registerKnown(r)
      continue
    }

    const closedIds = state.map((e) => e.id)
    const answer = await askResolve(transport, {
      kind: 'candidate',
      chapter_idx: chapterIdx,
      candidate: {
        surface: candidate.surface,
        kind: candidate.kind,
        declared_name: candidate.declared_name,
        quote: candidate.quote,
      },
      known_entities: state.map((e) => ({
        id: e.id,
        kind: e.kind,
        names: e.names,
        aliases: e.aliases,
        unresolved: e.unresolved,
      })),
      options: [...closedIds, 'none'],
    })
    const closed = new Set(closedIds)
    const scores: Record<string, number> = {}
    for (const [id, v] of Object.entries(answer.scores)) {
      if (id === 'none' || closed.has(id)) scores[id] = v
    }
    const decision = decideResolution(scores)

    const unresolvedMatch = state.find(
      (e) =>
        e.unresolved &&
        e.id !== (decision.action === 'link' ? decision.entityId : null) &&
        e.aliases.some((a) => fold(a) === surfaceKey),
    )

    let resolution: CandidateResolution
    if (unresolvedMatch && decision.action === 'link') {
      // Later chapter confirms the epithet: fold it into the winner with a
      // link from this chapter, instead of minting a second epithet entity.
      const winner = decision.entityId
      const mentionId = addMention(db, winner, spanOf(chapterId, candidate))
      addLink(db, { fromId: unresolvedMatch.id, toId: winner, chapterIdx })
      if (isProperNameSurface(candidate.surface, candidate.declared_name)) {
        addName(db, { entityId: winner, mentionId, chapterIdx })
      }
      resolution = {
        candidate,
        entityId: winner,
        action: 'link-unresolved',
        potentialMatchId: null,
      }
    } else if (unresolvedMatch) {
      // Same epithet again, still unconfirmed: keep the original entity.
      const mentionId = addMention(
        db,
        unresolvedMatch.id,
        spanOf(chapterId, candidate),
      )
      if (isProperNameSurface(candidate.surface, candidate.declared_name)) {
        addName(db, { entityId: unresolvedMatch.id, mentionId, chapterIdx })
      }
      resolution = {
        candidate,
        entityId: unresolvedMatch.id,
        action: 'reuse-unresolved',
        potentialMatchId: null,
      }
    } else if (decision.action === 'link') {
      const mentionId = addMention(
        db,
        decision.entityId,
        spanOf(chapterId, candidate),
      )
      if (isProperNameSurface(candidate.surface, candidate.declared_name)) {
        addName(db, { entityId: decision.entityId, mentionId, chapterIdx })
      }
      resolution = {
        candidate,
        entityId: decision.entityId,
        action: 'link',
        potentialMatchId: null,
      }
    } else {
      const created = createEntity(db, {
        bookId,
        kind: candidate.kind,
        chapterIdx,
        mention: spanOf(chapterId, candidate),
        unresolved: true,
        potentialMatchId: decision.potentialMatchId,
      })
      if (isProperNameSurface(candidate.surface, candidate.declared_name)) {
        addName(db, {
          entityId: created.entityId,
          mentionId: created.mentionId,
          chapterIdx,
        })
      }
      resolution = {
        candidate,
        entityId: created.entityId,
        action: 'new',
        potentialMatchId: decision.potentialMatchId,
      }
    }
    resolutions.push(resolution)
    registerKnown(resolution)
  }

  const resolveSurface = (surface: string | null): string | null => {
    if (!surface) return null
    const key = fold(surface)
    const fromChapter = thisBySurface.get(key) ?? thisByDeclared.get(key)
    if (fromChapter) return fromChapter
    for (const e of state) {
      if (e.names.some((n) => fold(n) === key)) return e.id
    }
    for (const e of state) {
      if (e.aliases.some((a) => fold(a) === key)) return e.id
    }
    return null
  }

  let factsWritten = 0
  let factsSkippedNovelty = 0
  let factsSkippedUnresolvable = 0
  for (const fact of discovered.facts) {
    const subjectId = resolveSurface(fact.subject_surface)
    if (!subjectId) {
      factsSkippedUnresolvable++
      continue
    }
    const objectId = resolveSurface(fact.object_surface)
    const answer = await askResolve(transport, {
      kind: 'fact',
      chapter_idx: chapterIdx,
      fact: {
        subject_surface: fact.subject_surface,
        subject_entity_id: subjectId,
        kind: fact.kind as FactKind,
        predicate: fact.predicate,
        object_surface: fact.object_surface,
        object_entity_id: objectId,
        value: fact.value,
        quote: fact.quote,
      },
    })
    if (answer.novelty < NOVELTY_THRESHOLD) {
      factsSkippedNovelty++
      continue
    }
    const spoiler = Math.min(3, Math.max(0, Math.trunc(answer.spoiler)))
    addFact(db, {
      bookId,
      entityId: subjectId,
      chapterId,
      kind: fact.kind,
      predicate: fact.predicate,
      objectEntityId: objectId,
      value: fact.value,
      quote: fact.quote,
      start: fact.quoteSpan.start,
      end: fact.quoteSpan.end,
      spoilerScore: spoiler,
      needsReview: spoiler >= 2,
    })
    factsWritten++
  }

  return {
    resolutions,
    factsWritten,
    factsSkippedNovelty,
    factsSkippedUnresolvable,
  }
}
