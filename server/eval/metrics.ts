// Eval metrics (plan section 6): legend state at chapter N vs hand labels.
// Detection runs over the surfaces the legend actually carries (name plus
// aliases), compared fold-insensitively against the labelled surfaces.

import type { Database } from 'bun:sqlite'
import { fold } from '../domain/normalize'
import { legendAt } from '../db/reader-view'
import { countFactsUpTo } from '../db/eval-queries'
import { chapterByIdx } from '../db/queries'
import { resolveChapter, type ChapterLabels } from './labels'

export interface ChapterMetrics {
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
): ChapterMetrics {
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

function rowsFor(m: ChapterMetrics): MetricRow[] {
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
  m: ChapterMetrics | ChapterMetrics[],
): string {
  if (Array.isArray(m)) {
    return m
      .map((x) => renderTable(`Capítulo ${x.chapter}`, rowsFor(x)))
      .join('\n\n')
  }
  return renderTable(`Capítulo ${m.chapter}`, rowsFor(m))
}
