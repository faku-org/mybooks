// Stage 1 metrics (plan section 6). Merge metrics are F2: nothing here looks at
// identity, only at what was detected and whether it is anchored in the text.

import { verify, type Span } from '../domain/verify'
import type { DiscoveryResult } from '../pipeline/discover'
import { resolveChapter, type ChapterLabels } from './labels'

export const THRESHOLDS = {
  personRecall: 0.8,
  inventedNames: 0,
  factQuoteValid: 0.9,
} as const

export interface Missed {
  key: string
  name: string | null
  surfaces: string[]
}

export interface Extra {
  surface: string
  quote: string
}

export interface ChapterMetrics {
  chapter: number
  peopleLabelled: number
  peopleDetected: number
  missed: Missed[]
  /** person candidates that hit no labelled span (informative, not a fail) */
  extras: Extra[]
  candidatesEmitted: number
  /** candidates and declared names in the output with no verified span */
  inventedNames: number
  /** emitted candidates the verifier dropped (the model's raw invention rate) */
  droppedCandidates: number
  factsEmitted: number
  factsVerified: number
  factsExpected: number | null
  /** labelled surfaces absent from the chapter text: a labelling error */
  labelErrors: { key: string; surface: string }[]
}

const overlaps = (a: Span, b: Span) => a.start < b.end && b.start < a.end

export function scoreChapter(
  labels: ChapterLabels,
  text: string,
  result: DiscoveryResult,
): ChapterMetrics {
  const resolved = resolveChapter(labels, text)
  const personSpans = result.candidates
    .filter((c) => c.kind === 'person')
    .map((c) => ({ c, span: c.surfaceSpan }))

  const missed: Missed[] = []
  let detected = 0
  for (const p of labels.people) {
    const own = resolved.spans.filter(
      (s) => s.key === p.key && s.role === 'person',
    )
    const hit = personSpans.some((ps) => own.some((s) => overlaps(s, ps.span)))
    if (hit) detected++
    else missed.push({ key: p.key, name: p.name ?? null, surfaces: p.surfaces })
  }

  const extras: Extra[] = personSpans
    .filter((ps) => !resolved.spans.some((s) => overlaps(s, ps.span)))
    .map(({ c }) => ({ surface: c.surface, quote: c.quote }))

  // the verifier already ran; this re-checks that nothing unverifiable survived
  let invented = 0
  for (const c of result.candidates) {
    if (!verify(c.surface, text).ok) invented++
    if (c.declaredName && !verify(c.declaredName, text).ok) invented++
  }

  return {
    chapter: labels.chapter,
    peopleLabelled: labels.people.length,
    peopleDetected: detected,
    missed,
    extras,
    candidatesEmitted: result.stats.candidatesEmitted,
    inventedNames: invented,
    droppedCandidates:
      result.stats.candidatesEmitted - result.stats.candidatesVerified,
    factsEmitted: result.stats.factsEmitted,
    factsVerified: result.stats.factsVerified,
    factsExpected: labels.facts_expected ?? null,
    labelErrors: resolved.missing,
  }
}

export interface Summary {
  personRecall: number
  inventedNames: number
  factQuoteValid: number
  rawDropRate: number
  pass: {
    personRecall: boolean
    inventedNames: boolean
    factQuoteValid: boolean
  }
  allPass: boolean
}

const ratio = (a: number, b: number) => (b === 0 ? 0 : a / b)

export function summarize(chapters: ChapterMetrics[]): Summary {
  const sum = (f: (c: ChapterMetrics) => number) =>
    chapters.reduce((n, c) => n + f(c), 0)
  const personRecall = ratio(
    sum((c) => c.peopleDetected),
    sum((c) => c.peopleLabelled),
  )
  const inventedNames = sum((c) => c.inventedNames)
  const factQuoteValid = ratio(
    sum((c) => c.factsVerified),
    sum((c) => c.factsEmitted),
  )
  const pass = {
    personRecall: personRecall >= THRESHOLDS.personRecall,
    inventedNames: inventedNames <= THRESHOLDS.inventedNames,
    factQuoteValid: factQuoteValid >= THRESHOLDS.factQuoteValid,
  }
  return {
    personRecall,
    inventedNames,
    factQuoteValid,
    rawDropRate: ratio(
      sum((c) => c.droppedCandidates),
      sum((c) => c.candidatesEmitted),
    ),
    pass,
    allPass: pass.personRecall && pass.inventedNames && pass.factQuoteValid,
  }
}

const pct = (x: number) => x.toFixed(2)

/** Markdown: the metric table plus every failing case. */
export function renderReport(chapters: ChapterMetrics[]): string {
  const s = summarize(chapters)
  const mark = (ok: boolean) => (ok ? 'pass' : '**FAIL**')
  const lines: string[] = []
  lines.push(
    '| metric | threshold | result | status |',
    '| --- | --- | --- | --- |',
  )
  const sum = (f: (c: ChapterMetrics) => number) =>
    chapters.reduce((n, c) => n + f(c), 0)
  lines.push(
    `| person recall | >= ${THRESHOLDS.personRecall} | ${pct(s.personRecall)} (${sum((c) => c.peopleDetected)}/${sum((c) => c.peopleLabelled)}) | ${mark(s.pass.personRecall)} |`,
    `| invented names in output | 0 | ${s.inventedNames} | ${mark(s.pass.inventedNames)} |`,
    `| facts with valid quote | >= ${THRESHOLDS.factQuoteValid} | ${pct(s.factQuoteValid)} (${sum((c) => c.factsVerified)}/${sum((c) => c.factsEmitted)}) | ${mark(s.pass.factQuoteValid)} |`,
    `| candidates dropped by verifier | informative | ${pct(s.rawDropRate)} (${sum((c) => c.droppedCandidates)}/${sum((c) => c.candidatesEmitted)}) | n/a |`,
  )
  lines.push(
    '',
    '| chapter | people detected | candidates dropped | facts valid | facts expected | extra person candidates |',
    '| --- | --- | --- | --- | --- | --- |',
  )
  for (const c of chapters) {
    lines.push(
      `| ${c.chapter} | ${c.peopleDetected}/${c.peopleLabelled} | ${c.droppedCandidates}/${c.candidatesEmitted} | ${c.factsVerified}/${c.factsEmitted} | ${c.factsExpected ?? '-'} | ${c.extras.length} |`,
    )
  }
  for (const c of chapters) {
    if (c.missed.length > 0) {
      lines.push('', `Missed people, chapter ${c.chapter}:`)
      for (const m of c.missed) {
        lines.push(
          `- ${m.name ?? m.key}: ${m.surfaces.slice(0, 4).join(' / ')}`,
        )
      }
    }
  }
  for (const c of chapters) {
    if (c.extras.length > 0) {
      lines.push(
        '',
        `Person candidates outside the labels, chapter ${c.chapter}:`,
      )
      for (const e of c.extras.slice(0, 8)) {
        lines.push(`- "${e.surface}" in "${e.quote.slice(0, 90)}"`)
      }
    }
  }
  return lines.join('\n')
}
