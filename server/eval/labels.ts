// Hand-labelled ground truth. Labels name surfaces, not offsets; offsets are
// resolved against the ingested text with the same verifier the pipeline uses.

import { Type, type Static } from 'typebox'
import { Value } from 'typebox/value'
import { locateAll, type Span } from '../domain/verify'

const Person = Type.Object({
  key: Type.String(),
  name: Type.Optional(Type.Union([Type.String(), Type.Null()])),
  named_here: Type.Optional(Type.Boolean()),
  same_as: Type.Optional(Type.String()),
  confirmed_in: Type.Optional(Type.Integer()),
  surfaces: Type.Array(Type.String()),
  /** spans the book implies but does not confirm: never count against merges */
  inferred: Type.Optional(Type.Array(Type.String())),
})

const Optional = Type.Object({
  key: Type.String(),
  note: Type.Optional(Type.String()),
  surfaces: Type.Array(Type.String()),
})

export const ChapterLabels = Type.Object({
  chapter: Type.Integer({ minimum: 1 }),
  people: Type.Array(Person),
  optional: Type.Optional(Type.Array(Optional)),
  facts_expected: Type.Optional(Type.Integer()),
  hard_cases: Type.Optional(Type.Array(Type.String())),
})
export type ChapterLabels = Static<typeof ChapterLabels>

export interface ResolvedSpan extends Span {
  key: string
  surface: string
  role: 'person' | 'inferred' | 'optional'
}

export interface ResolvedChapter {
  labels: ChapterLabels
  spans: ResolvedSpan[]
  /** surfaces that were not found in the chapter text: a labelling error */
  missing: { key: string; surface: string }[]
  counts: Map<string, number>
}

export async function loadLabels(path: string): Promise<ChapterLabels[]> {
  const raw = await Bun.file(path).text()
  return raw
    .split('\n')
    .filter((l) => l.trim().length > 0)
    .map((line, i) => {
      const parsed: unknown = JSON.parse(line)
      if (!Value.Check(ChapterLabels, parsed)) {
        const err = [...Value.Errors(ChapterLabels, parsed)][0]
        throw new Error(`${path}:${i + 1}: ${err?.message ?? 'invalid labels'}`)
      }
      return parsed
    })
}

const overlaps = (a: Span, b: Span) => a.start < b.end && b.start < a.end

/**
 * Longest surfaces claim their spans first, so "Golfín" inside
 * "Carlos Golfín" belongs to Carlos, not to Teodoro.
 */
export function resolveChapter(
  labels: ChapterLabels,
  text: string,
): ResolvedChapter {
  const wanted: { key: string; surface: string; role: ResolvedSpan['role'] }[] =
    []
  for (const p of labels.people) {
    for (const s of p.surfaces)
      wanted.push({ key: p.key, surface: s, role: 'person' })
    for (const s of p.inferred ?? [])
      wanted.push({ key: p.key, surface: s, role: 'inferred' })
  }
  for (const o of labels.optional ?? []) {
    for (const s of o.surfaces)
      wanted.push({ key: o.key, surface: s, role: 'optional' })
  }
  wanted.sort((a, b) => b.surface.length - a.surface.length)

  const spans: ResolvedSpan[] = []
  const missing: ResolvedChapter['missing'] = []
  const counts = new Map<string, number>()
  for (const w of wanted) {
    const found = locateAll(w.surface, text).filter(
      (s) => !spans.some((c) => overlaps(c, s)),
    )
    counts.set(`${w.key}\t${w.surface}`, found.length)
    if (found.length === 0) missing.push({ key: w.key, surface: w.surface })
    for (const s of found) spans.push({ ...s, ...w })
  }
  spans.sort((a, b) => a.start - b.start)
  return { labels, spans, missing, counts }
}
