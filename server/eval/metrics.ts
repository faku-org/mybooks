// Stage 1 metrics (plan section 6). Merge metrics are F2: nothing here looks at
// identity, only at what was detected and whether it is anchored in the text.

import { verify, type Span } from '../domain/verify'
import type { DiscoveryResult } from '../pipeline/discover'
import type { Database } from 'bun:sqlite'
import { fold } from '../domain/normalize'
import { legendAt } from '../db/reader-view'
import { countFactsUpTo } from '../db/eval-queries'
import { chapterByIdx } from '../db/queries'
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

// --- Legend-state metrics (from main's eval path): DB legend at chapter N vs labels. ---

export interface LegendChapterMetrics {
  chapter: number
  /** detected labelled people / labelled people present in this chapter */
  recall: number
  detected: number
  labelled: number
  /** legend names that match no labelled surface (must be 0) */
  inventedNames: number
  /** pairs of labelled people detected through the same legend entity (must be 0) */
  falseMerges: number
  /** legend rows revealed after this chapter (must be 0) */
  spoilerLeaks: number
  /** legend entities still unresolved (informational, never a failure) */
  unresolvedEpithets: number
  /** verified facts / stored facts at chapters <= idx (threshold 0.9) */
  factsWithValidQuote: number
  factsEmitted: number
  factsVerified: number
  /** labelled surfaces missing from the chapter text (labelling errors) */
  missingSurfaces: number
}

export function evaluateAt(
  db: Database,
  bookId: string,
  labels: ChapterLabels,
  idx: number,
): LegendChapterMetrics {
  const chapter = chapterByIdx(db, bookId, idx)
  if (!chapter) throw new Error(`chapter ${idx} not found for book ${bookId}`)
  const legend = legendAt(db, bookId, idx)
  const resolved = resolveChapter(labels, chapter.text)

  // People present in this chapter text; fall back to everyone labelled when
  // no surface resolves (so a broken label set cannot fake a perfect score).
  const presentKeys = new Set(
    resolved.spans.filter((s) => s.role === 'person').map((s) => s.key),
  )
  const people =
    presentKeys.size > 0
      ? labels.people.filter((p) => presentKeys.has(p.key))
      : labels.people

  const surfacesOf = (surfaces: string[], name?: string | null): Set<string> =>
    new Set([...surfaces, ...(name ? [name] : [])].map((s) => fold(s)))
  const labelledByKey = new Map(
    people.map((p) => [p.key, surfacesOf(p.surfaces, p.name)]),
  )

  const legendSurfaces = legend.entities.map((e) => ({
    id: e.id,
    name: e.name,
    folds: surfacesOf(e.aliases, e.name),
  }))

  const detectedByKey = new Map<string, string>()
  for (const [key, wanted] of labelledByKey) {
    const hit = legendSurfaces.find((e) =>
      [...wanted].some((w) => e.folds.has(w)),
    )
    if (hit) detectedByKey.set(key, hit.id)
  }
  const detected = detectedByKey.size
  const recall = people.length > 0 ? detected / people.length : 0

  const byEntity = new Map<string, number>()
  for (const entityId of detectedByKey.values()) {
    byEntity.set(entityId, (byEntity.get(entityId) ?? 0) + 1)
  }
  let falseMerges = 0
  for (const n of byEntity.values()) falseMerges += (n * (n - 1)) / 2

  const allowed = new Set<string>()
  for (const p of labels.people) {
    for (const s of surfacesOf(p.surfaces, p.name)) allowed.add(s)
  }
  for (const o of labels.optional ?? []) {
    for (const s of o.surfaces) allowed.add(fold(s))
  }
  let inventedNames = 0
  for (const e of legend.entities) {
    if (e.name !== null && !allowed.has(fold(e.name))) inventedNames++
  }

  let spoilerLeaks = 0
  for (const e of legend.entities) {
    if (e.first_seen > idx) spoilerLeaks++
    for (const f of e.facts) if (f.chapter > idx) spoilerLeaks++
  }

  const counts = countFactsUpTo(db, bookId, idx)
  return {
    chapter: idx,
    recall,
    detected,
    labelled: people.length,
    inventedNames,
    falseMerges,
    spoilerLeaks,
    unresolvedEpithets: legend.entities.filter((e) => e.unresolved).length,
    factsWithValidQuote: counts.total > 0 ? counts.verified / counts.total : 1,
    factsEmitted: counts.total,
    factsVerified: counts.verified,
    missingSurfaces: resolved.missing.length,
  }
}

interface MetricRow {
  metric: string
  value: string
  threshold: string
  pass: boolean | null
}

function rowsFor(m: LegendChapterMetrics): MetricRow[] {
  return [
    {
      metric: 'recall de personajes',
      value: `${m.recall.toFixed(2)} (${m.detected}/${m.labelled})`,
      threshold: '>= 0.80',
      pass: m.recall >= 0.8,
    },
    {
      metric: 'nombres inventados',
      value: String(m.inventedNames),
      threshold: '0',
      pass: m.inventedNames === 0,
    },
    {
      metric: 'fusiones falsas',
      value: String(m.falseMerges),
      threshold: '0',
      pass: m.falseMerges === 0,
    },
    {
      metric: 'fuga de spoiler',
      value: String(m.spoilerLeaks),
      threshold: '0',
      pass: m.spoilerLeaks === 0,
    },
    {
      metric: 'hechos con cita válida',
      value: `${m.factsWithValidQuote.toFixed(2)} (${m.factsVerified}/${m.factsEmitted})`,
      threshold: '>= 0.90',
      pass: m.factsWithValidQuote >= 0.9,
    },
    {
      metric: 'epítetos sin resolver',
      value: String(m.unresolvedEpithets),
      threshold: 'informativo',
      pass: null,
    },
  ]
}

function renderTable(title: string, rows: MetricRow[]): string {
  const lines = [
    `## ${title}`,
    '',
    '| métrica | valor | umbral (plan §6) | estado |',
    '| --- | --- | --- | --- |',
    ...rows.map(
      (r) =>
        `| ${r.metric} | ${r.value} | ${r.threshold} | ${r.pass === null ? 'info' : r.pass ? 'PASS' : 'FAIL'} |`,
    ),
  ]
  return lines.join('\n')
}

/** Markdown metric table(s) with the plan section 6 thresholds. */
export function formatMetricsTable(
  m: LegendChapterMetrics | LegendChapterMetrics[],
): string {
  if (Array.isArray(m)) {
    return m
      .map((x) => renderTable(`Capítulo ${x.chapter}`, rowsFor(x)))
      .join('\n\n')
  }
  return renderTable(`Capítulo ${m.chapter}`, rowsFor(m))
}
