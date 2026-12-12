// Stage 1: discovery. The model proposes candidates and facts for ONE chapter;
// the verifier decides. No resolution here (invariant 4): a candidate is a
// surface in the text, nothing says who it is. Resolution is stage 2.

import { Type, type Static } from 'typebox'
import { Value } from 'typebox/value'
import { fold } from '../domain/normalize'
import { anchor, type Span } from '../domain/verify'
import { sha256 } from '../llm/fixtures'
import type { LlmClient, LlmUsage } from '../llm/types'

export const PROMPT_VERSION = 1
export const CONTEXT_BUDGET_TOKENS = 6000
const MAX_SPLIT_DEPTH = 2

const Kind = Type.Union([
  Type.Literal('person'),
  Type.Literal('place'),
  Type.Literal('org'),
  Type.Literal('object'),
  Type.Literal('concept'),
])
const FactKind = Type.Union([
  Type.Literal('attribute'),
  Type.Literal('action'),
  Type.Literal('relation'),
])
const NullableString = Type.Union([Type.String(), Type.Null()])

/** The stage 1 JSON contract (plan section 3). */
export const DiscoveryOutput = Type.Object({
  candidates: Type.Array(
    Type.Object({
      surface: Type.String({ minLength: 1 }),
      kind: Kind,
      quote: Type.String({ minLength: 1 }),
      declared_name: NullableString,
      notes: Type.Optional(NullableString),
    }),
  ),
  facts: Type.Array(
    Type.Object({
      subject_surface: Type.String({ minLength: 1 }),
      kind: FactKind,
      predicate: Type.String({ minLength: 1 }),
      object_surface: Type.Optional(NullableString),
      value: Type.Optional(NullableString),
      quote: Type.String({ minLength: 1 }),
    }),
  ),
})
export type DiscoveryOutput = Static<typeof DiscoveryOutput>

export interface KnownEntity {
  id: string
  name: string | null
  aliases: string[]
  summary: string | null
}

export interface VerifiedCandidate {
  surface: string
  kind: Static<typeof Kind>
  quote: string
  quoteSpan: Span
  surfaceSpan: Span
  declaredName: string | null
  declaredNameSpan: Span | null
  notes: string | null
}

export interface VerifiedFact {
  subjectSurface: string
  kind: Static<typeof FactKind>
  predicate: string
  objectSurface: string | null
  value: string | null
  quote: string
  quoteSpan: Span
}

export interface Dropped {
  what: 'candidate' | 'fact'
  reason: string
  surface: string
  quote: string
}

export interface DiscoveryStats {
  candidatesEmitted: number
  candidatesVerified: number
  factsEmitted: number
  factsVerified: number
  /** declared names that did not verify (the candidate stays, the name is cleared) */
  declaredNamesDropped: number
  /** model calls made, including retries */
  calls: number
  /** scene splits triggered by invalid output */
  splits: number
  usage: LlmUsage
  contextTokens: number
}

export interface DiscoveryResult {
  chapter: number
  candidates: VerifiedCandidate[]
  facts: VerifiedFact[]
  dropped: Dropped[]
  stats: DiscoveryStats
}

export class DiscoveryError extends Error {}

const SYSTEM = `You extract entity candidates and facts from ONE chapter of a novel, for a reader's companion.
You are a proposer: a verifier checks every string you return against the chapter text, character by character, and discards what does not match.

Return ONLY a JSON object: {"candidates": [...], "facts": [...]}.

candidates: every distinct way the chapter refers to a person, place, organization, notable object or concept that matters to the story.
- "surface": copied EXACTLY from the chapter (same words, same order). Shortest self-contained expression: "el viajero", "Teodoro Golfín", "la Nela".
- Include epithets, titles, kinship terms and descriptions of people ("el ciego", "una muchacha", "mi madre"), also when the person is never named. List each distinct surface once, but keep a separate candidate when a different surface refers to a person, even if you suspect it is the same person.
- Do NOT decide who a surface is. Do not merge surfaces. Do not rewrite a surface using the known entities: they only tell you what was seen in earlier chapters.
- "quote": one verbatim, contiguous passage (up to ~200 characters) from the chapter that contains the surface.
- "declared_name": the entity's proper name ONLY if this very quote states it ("se llamaba Teodoro", "la Nela"); otherwise null. Never guess or complete a name.
- "kind": person | place | org | object | concept.
- "notes": short, optional, in English, no information beyond this chapter.

facts: the 8 to 15 most informative things this chapter reveals about the candidates (attributes, actions, relations). Skip trivia (walked, looked, breathed).
- "subject_surface": exactly the "surface" of one of your candidates.
- "kind": attribute | action | relation. "predicate": short verb phrase or attribute name in Spanish, lowercase.
- "object_surface": the "surface" of another candidate if the fact is between two entities, else null. "value": free text if the fact has a value, else null.
- "quote": verbatim, contiguous passage from the chapter that supports the fact.

Use only this chapter's text. Never use knowledge of the book from outside it. Output nothing but the JSON.`

/** ~3 chars per token: pessimistic for Spanish, so the budget is never exceeded. */
export function estimateTokens(s: string): number {
  return Math.ceil(s.length / 3)
}

/**
 * Compact known entities for the prompt, within the token budget. Pressure is
 * relieved by dropping summaries, then aliases, then the oldest entities,
 * never by touching the chapter.
 */
export function buildContext(
  known: KnownEntity[],
  budget: number = CONTEXT_BUDGET_TOKENS,
): { text: string; tokens: number } {
  const line = (e: KnownEntity, aliases: number, withSummary: boolean) => {
    const a = e.aliases.slice(0, aliases)
    const parts = [e.id, e.name ?? '(unnamed)']
    if (a.length > 0) parts.push(`aka ${a.join(' | ')}`)
    if (withSummary && e.summary) parts.push(`- ${e.summary}`)
    return parts.join(' · ')
  }
  const render = (list: KnownEntity[], aliases: number, summaries: boolean) =>
    list.map((e) => line(e, aliases, summaries)).join('\n')

  for (const [aliases, summaries] of [
    [8, true],
    [8, false],
    [3, false],
    [1, false],
  ] as const) {
    const text = render(known, aliases, summaries)
    if (estimateTokens(text) <= budget) {
      return { text, tokens: estimateTokens(text) }
    }
  }
  let list = known
  while (list.length > 0) {
    list = list.slice(1)
    const text = render(list, 1, false)
    if (estimateTokens(text) <= budget) {
      return { text, tokens: estimateTokens(text) }
    }
  }
  return { text: '', tokens: 0 }
}

/** Splits at paragraph breaks into `parts` chunks of similar size. */
export function splitScenes(text: string, parts: number): string[] {
  const paras = text.split(/\n{2,}/)
  if (paras.length < 2) return [text]
  const target = text.length / parts
  const out: string[] = []
  let cur: string[] = []
  let size = 0
  for (const p of paras) {
    cur.push(p)
    size += p.length
    if (size >= target && out.length < parts - 1) {
      out.push(cur.join('\n\n'))
      cur = []
      size = 0
    }
  }
  if (cur.length > 0) out.push(cur.join('\n\n'))
  return out
}

function parseOutput(raw: string): DiscoveryOutput {
  const fenced = /```(?:json)?\s*([\s\S]*?)```/.exec(raw)
  const body = (fenced?.[1] ?? raw).trim()
  const start = body.indexOf('{')
  const end = body.lastIndexOf('}')
  if (start < 0 || end <= start) throw new Error('no JSON object')
  const parsed: unknown = JSON.parse(body.slice(start, end + 1))
  if (!Value.Check(DiscoveryOutput, parsed)) {
    const err = [...Value.Errors(DiscoveryOutput, parsed)][0]
    throw new Error(
      `contract: ${err?.instancePath ?? ''} ${err?.message ?? ''}`,
    )
  }
  return parsed
}

export interface DiscoverInput {
  chapter: number
  text: string
  known: KnownEntity[]
  /** fixture namespace, e.g. "marianela/ch2" */
  fixtureKey: string
}

const EMPTY_USAGE: LlmUsage = {
  promptTokens: 0,
  completionTokens: 0,
  reasoningTokens: 0,
  cacheHitTokens: 0,
}

export async function discover(
  llm: LlmClient,
  input: DiscoverInput,
): Promise<DiscoveryResult> {
  const ctx = buildContext(input.known)
  const stats: DiscoveryStats = {
    candidatesEmitted: 0,
    candidatesVerified: 0,
    factsEmitted: 0,
    factsVerified: 0,
    declaredNamesDropped: 0,
    calls: 0,
    splits: 0,
    usage: { ...EMPTY_USAGE },
    contextTokens: ctx.tokens,
  }

  const run = async (
    scene: string,
    key: string,
    depth: number,
  ): Promise<DiscoveryOutput[]> => {
    const part = key === 'whole' ? '' : ' (one part of the chapter)'
    const user = [
      `Chapter ${input.chapter}${part}.`,
      ctx.text
        ? `Entities seen in earlier chapters (id · name · aliases), for orientation only:\n${ctx.text}`
        : 'No entities seen yet.',
      `<chapter>\n${scene}\n</chapter>`,
    ].join('\n\n')
    stats.calls++
    const res = await llm.complete({
      task: 'discover',
      system: SYSTEM,
      user,
      key: `${input.fixtureKey}/${key}`,
      inputHash: await sha256(`${PROMPT_VERSION}\n${SYSTEM}\n${scene}`),
    })
    for (const k of Object.keys(stats.usage) as (keyof LlmUsage)[]) {
      stats.usage[k] += res.usage[k]
    }
    try {
      return [parseOutput(res.content)]
    } catch (e) {
      const why = (e as Error).message
      if (depth >= MAX_SPLIT_DEPTH) {
        throw new DiscoveryError(
          `chapter ${input.chapter}: invalid output after ${depth} splits (${why})`,
        )
      }
      const parts = splitScenes(scene, 2)
      if (parts.length < 2) {
        throw new DiscoveryError(
          `chapter ${input.chapter}: invalid output, nothing to split (${why})`,
        )
      }
      stats.splits++
      const base = key === 'whole' ? 'scene' : key
      const out: DiscoveryOutput[] = []
      for (const [i, p] of parts.entries()) {
        out.push(...(await run(p, `${base}-${i}`, depth + 1)))
      }
      return out
    }
  }

  const outputs = await run(input.text, 'whole', 0)
  return verifyOutputs(input.chapter, input.text, outputs, stats)
}

/** Every surface, name and quote must exist in the chapter. Else it is dropped. */
export function verifyOutputs(
  chapter: number,
  text: string,
  outputs: DiscoveryOutput[],
  stats: DiscoveryStats,
): DiscoveryResult {
  const candidates: VerifiedCandidate[] = []
  const facts: VerifiedFact[] = []
  const dropped: Dropped[] = []
  const seenCandidate = new Set<string>()
  const seenFact = new Set<string>()

  for (const out of outputs) {
    for (const c of out.candidates) {
      stats.candidatesEmitted++
      const a = anchor(c.surface, c.quote, text)
      if (!a.quote || !a.surface) {
        dropped.push({
          what: 'candidate',
          reason: a.quote ? 'surface not in chapter' : 'quote not in chapter',
          surface: c.surface,
          quote: c.quote,
        })
        continue
      }
      let declaredName: string | null = null
      let declaredNameSpan: Span | null = null
      if (c.declared_name && c.declared_name.trim().length > 0) {
        const d = anchor(c.declared_name, c.quote, text)
        if (d.quote && d.surface) {
          declaredName = c.declared_name
          declaredNameSpan = d.surface
        } else {
          stats.declaredNamesDropped++
        }
      }
      const key = `${c.kind}\t${fold(c.surface)}\t${a.surface.start}`
      if (seenCandidate.has(key)) continue
      seenCandidate.add(key)
      stats.candidatesVerified++
      candidates.push({
        surface: c.surface,
        kind: c.kind,
        quote: c.quote,
        quoteSpan: a.quote,
        surfaceSpan: a.surface,
        declaredName,
        declaredNameSpan,
        notes: c.notes ?? null,
      })
    }
  }

  const known = new Set(candidates.map((c) => fold(c.surface)))
  for (const out of outputs) {
    for (const f of out.facts) {
      stats.factsEmitted++
      const a = anchor(f.subject_surface, f.quote, text)
      const reason = !a.quote
        ? 'quote not in chapter'
        : !known.has(fold(f.subject_surface))
          ? 'subject is not a verified candidate'
          : null
      if (reason || !a.quote) {
        dropped.push({
          what: 'fact',
          reason: reason ?? 'quote not in chapter',
          surface: f.subject_surface,
          quote: f.quote,
        })
        continue
      }
      const key = `${fold(f.subject_surface)}\t${fold(f.predicate)}\t${a.quote.start}`
      if (seenFact.has(key)) continue
      seenFact.add(key)
      stats.factsVerified++
      const obj = f.object_surface ?? null
      facts.push({
        subjectSurface: f.subject_surface,
        kind: f.kind,
        predicate: f.predicate,
        objectSurface: obj && known.has(fold(obj)) ? obj : null,
        value: f.value ?? (obj && !known.has(fold(obj)) ? obj : null),
        quote: f.quote,
        quoteSpan: a.quote,
      })
    }
  }
  candidates.sort((x, y) => x.surfaceSpan.start - y.surfaceSpan.start)
  facts.sort((x, y) => x.quoteSpan.start - y.quoteSpan.start)
  return { chapter, candidates, facts, dropped, stats }
}
