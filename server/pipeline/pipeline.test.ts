import { describe, expect, test } from 'bun:test'
import type { Database } from 'bun:sqlite'
import { fold } from '../domain/normalize'
import { openDb } from '../db/connection'
import { legendAt } from '../db/reader-view'
import {
  addMention,
  addName,
  createEntity,
  insertBook,
  insertChapters,
  setEntitySummary,
} from '../db/writes'
import {
  estimateTokens,
  recordingTransport,
  type LlmRequest,
} from '../llm/client'
import { enforceWordLimit } from './compress'
import { decideResolution, isProperNameSurface } from './resolve'
import { processChapter, processRange, rebuildFrom } from './process'
import { evaluateAt, formatMetricsTable } from '../eval/metrics'
import type { ChapterLabels } from '../eval/labels'

// Synthetic 3 chapters (Spanish): an epithet character ("el hombre del abrigo
// gris") named late as Marcos Gil, plus two similar names (Marcos Gil /
// Marcos Gil Jr) that must never merge.
const CH1 =
  'Marcos Gil respiró hondo en el andén. Marcos Gil Jr llegó corriendo y saludó a su padre. ' +
  'El hombre del abrigo gris entró en la estación y se sentó junto a la ventana. ' +
  'Nadie habló con el hombre del abrigo gris durante el viaje. ' +
  'Marcos Gil compró un billete y ocultó un secreto en su maleta.'
const CH2 =
  'Marcos Gil esperó en el andén. Marcos Gil Jr leía un periódico junto a su padre. ' +
  'El hombre del abrigo gris miraba el río desde el puente.'
const CH3 =
  'El hombre del abrigo gris se presentó como Marcos Gil ante el juez. ' +
  '—Soy yo —dijo el hombre del abrigo gris y mostró sus papeles. ' +
  'Marcos Gil Jr abrazó a su padre. Marcos Gil Jr hereda el secreto de su familia.'
const CH = [CH1, CH2, CH3]

function stage1For(text: string, wrongBillete: boolean) {
  if (text.includes('compró un billete')) {
    return {
      candidates: [
        {
          surface: 'Marcos Gil',
          kind: 'person',
          quote:
            'Marcos Gil compró un billete y ocultó un secreto en su maleta',
          declared_name: 'Marcos Gil',
        },
        {
          surface: 'Marcos Gil Jr',
          kind: 'person',
          quote: 'Marcos Gil Jr llegó corriendo',
          declared_name: 'Marcos Gil Jr',
        },
        {
          surface: 'el hombre del abrigo gris',
          kind: 'person',
          quote: 'El hombre del abrigo gris entró en la estación',
          declared_name: null,
        },
        {
          surface: 'Lorena Fantasma',
          kind: 'person',
          quote: 'Lorena Fantasma apareció en la estación',
          declared_name: 'Lorena Fantasma',
        },
        {
          surface: 'Marcos Gil',
          kind: 'person',
          quote: 'Marcos Gil bailó sobre el tejado en llamas',
          declared_name: 'Marcos Gil',
        },
      ],
      facts: [
        {
          subject_surface: 'el hombre del abrigo gris',
          kind: 'action',
          predicate: 'se sienta',
          object_surface: null,
          value: 'junto a la ventana',
          quote: 'se sentó junto a la ventana',
        },
        {
          subject_surface: 'Marcos Gil',
          kind: 'action',
          predicate: wrongBillete
            ? 'compró un billete falso'
            : 'compró un billete',
          object_surface: null,
          value: wrongBillete ? 'un billete falso' : 'un billete',
          quote: 'compró un billete',
        },
        {
          subject_surface: 'Marcos Gil',
          kind: 'action',
          predicate: 'respira',
          object_surface: null,
          value: 'hondo',
          quote: 'respiró hondo',
        },
        {
          subject_surface: 'Marcos Gil',
          kind: 'attribute',
          predicate: 'oculta un secreto',
          object_surface: null,
          value: 'en su maleta',
          quote: 'ocultó un secreto en su maleta',
        },
        {
          subject_surface: 'Lorena Fantasma',
          kind: 'action',
          predicate: 'aparece',
          object_surface: null,
          value: null,
          quote: 'llegó corriendo',
        },
        {
          subject_surface: 'Marcos Gil',
          kind: 'action',
          predicate: 'baila',
          object_surface: null,
          value: null,
          quote: 'bailó sobre el tejado en llamas',
        },
      ],
    }
  }
  if (text.includes('leía un periódico')) {
    return {
      candidates: [
        {
          surface: 'Marcos Gil',
          kind: 'person',
          quote: 'Marcos Gil esperó en el andén',
          declared_name: 'Marcos Gil',
        },
        {
          surface: 'Marcos Gil Jr',
          kind: 'person',
          quote: 'Marcos Gil Jr leía un periódico',
          declared_name: 'Marcos Gil Jr',
        },
        {
          surface: 'el hombre del abrigo gris',
          kind: 'person',
          quote: 'El hombre del abrigo gris miraba el río desde el puente',
          declared_name: null,
        },
      ],
      facts: [
        {
          subject_surface: 'Marcos Gil Jr',
          kind: 'action',
          predicate: 'lee',
          object_surface: null,
          value: 'un periódico',
          quote: 'leía un periódico',
        },
        {
          subject_surface: 'el hombre del abrigo gris',
          kind: 'action',
          predicate: 'mira',
          object_surface: null,
          value: 'el río',
          quote: 'miraba el río desde el puente',
        },
      ],
    }
  }
  if (text.includes('se presentó como Marcos Gil')) {
    return {
      candidates: [
        {
          surface: 'el hombre del abrigo gris',
          kind: 'person',
          quote:
            'El hombre del abrigo gris se presentó como Marcos Gil ante el juez',
          declared_name: 'Marcos Gil',
        },
        {
          surface: 'Marcos Gil',
          kind: 'person',
          quote: 'se presentó como Marcos Gil ante el juez',
          declared_name: 'Marcos Gil',
        },
        {
          surface: 'Marcos Gil Jr',
          kind: 'person',
          quote: 'Marcos Gil Jr abrazó a su padre',
          declared_name: 'Marcos Gil Jr',
        },
      ],
      facts: [
        {
          subject_surface: 'el hombre del abrigo gris',
          kind: 'action',
          predicate: 'se presenta',
          object_surface: null,
          value: 'como Marcos Gil ante el juez',
          quote: 'se presentó como Marcos Gil ante el juez',
        },
        {
          subject_surface: 'Marcos Gil Jr',
          kind: 'attribute',
          predicate: 'hereda el secreto',
          object_surface: null,
          value: 'de su familia',
          quote: 'hereda el secreto de su familia',
        },
      ],
    }
  }
  throw new Error('fake handler: unknown chapter text')
}

interface FakeOptions {
  wrongBillete?: boolean
}

function makeHandler(opts: FakeOptions = {}) {
  const wrongBillete = opts.wrongBillete ?? false
  return (req: LlmRequest): string => {
    const system = req.messages.find((m) => m.role === 'system')?.content ?? ''
    const user = req.messages.filter((m) => m.role === 'user').pop()
    const payload = JSON.parse(user?.content ?? '{}') as Record<string, unknown>
    if (system.includes('[stage1-discover]')) {
      return JSON.stringify(
        stage1For(String(payload.chapter_text ?? ''), wrongBillete),
      )
    }
    if (system.includes('[stage2-resolve]')) {
      if (payload.kind === 'fact') {
        const fact = payload.fact as { predicate: string }
        const predicate = fold(fact.predicate)
        const novelty = predicate.includes('respira') ? 0.05 : 0.95
        const spoiler = predicate.includes('hereda el secreto')
          ? 3
          : predicate.includes('oculta un secreto')
            ? 2
            : 0
        return JSON.stringify({ scores: {}, novelty, spoiler })
      }
      const candidate = payload.candidate as { surface: string }
      const chapterIdx = Number(payload.chapter_idx ?? 0)
      const known = (payload.known_entities ?? []) as {
        id: string
        names: string[]
      }[]
      const marcosId = known.find((e) => e.names.includes('Marcos Gil'))?.id
      const jrId = known.find((e) => e.names.includes('Marcos Gil Jr'))?.id
      const surface = fold(candidate.surface)
      const scores: Record<string, number> = {}
      const put = (id: string | undefined, v: number) => {
        if (id) scores[id] = v
      }
      if (surface.includes('abrigo gris')) {
        if (chapterIdx === 1) {
          put(marcosId, 0.48)
          put(jrId, 0.44)
          scores.none = 0.08
        } else if (chapterIdx === 2) {
          put(marcosId, 0.45)
          put(jrId, 0.4)
          scores.none = 0.15
        } else {
          put(marcosId, 0.92)
          put(jrId, 0.03)
          scores.none = 0.05
        }
      } else if (surface === 'marcos gil jr') {
        if (jrId) {
          put(jrId, 0.9)
          put(marcosId, 0.05)
          scores.none = 0.05
        } else {
          put(marcosId, 0.2)
          scores.none = 0.75
        }
      } else if (surface === 'marcos gil') {
        if (marcosId) {
          put(marcosId, 0.9)
          put(jrId, 0.05)
          scores.none = 0.05
        } else {
          put(jrId, 0.1)
          scores.none = 0.9
        }
      } else {
        scores.none = 1
      }
      return JSON.stringify({ scores, novelty: 0.95, spoiler: 0 })
    }
    if (system.includes('[stage3-compress]')) {
      const longSummary = Array.from(
        { length: 80 },
        (_, i) => `detalle${i}`,
      ).join(' ')
      const changed = (payload.entities_changed ?? []) as { id: string }[]
      return JSON.stringify({
        chapter_summary: `Resumen objetivo del capítulo ${String(payload.chapter_idx)}.`,
        entities: changed.map((e) => ({ id: e.id, summary: longSummary })),
      })
    }
    return '{}'
  }
}

function makeTransports(opts: FakeOptions = {}) {
  const handler = makeHandler(opts)
  const discover = recordingTransport(handler)
  const resolve = recordingTransport(handler)
  const compress = recordingTransport(handler)
  return {
    transports: {
      discover: discover.transport,
      resolve: resolve.transport,
      compress: compress.transport,
    },
    discover,
    resolve,
    compress,
  }
}

function seed(texts: string[]): {
  db: Database
  bookId: string
  chapterIds: string[]
} {
  const db = openDb(':memory:')
  const bookId = insertBook(db, {
    slug: 'synthetic',
    title: 'Synthetic',
    author: null,
    sha256: 'synthetic-sha',
  })
  insertChapters(
    db,
    bookId,
    texts.map((text, i) => ({ ord: i + 1, idx: i + 1, title: null, text })),
  )
  const chapterIds = db
    .query<{ id: string }, [string]>(
      'SELECT id FROM chapter WHERE book_id = ? AND idx IS NOT NULL ORDER BY idx',
    )
    .all(bookId)
    .map((r) => r.id)
  return { db, bookId, chapterIds }
}

const hasEpithet = (aliases: string[]) =>
  aliases.some((a) => fold(a).includes('hombre del abrigo gris'))

describe('stage 2 decision rules (pure)', () => {
  test('near-tie between two named ids creates a new entity with potential match', () => {
    const d = decideResolution({ a: 0.48, b: 0.44, none: 0.08 })
    expect(d.action).toBe('new')
    if (d.action === 'new') expect(d.potentialMatchId).toBe('a')
  })

  test('clear named winner links', () => {
    const d = decideResolution({ a: 0.9, b: 0.05, none: 0.05 })
    expect(d.action).toBe('link')
    if (d.action === 'link') expect(d.entityId).toBe('a')
  })

  test('none on top creates a new entity; close second becomes potential match', () => {
    const clear = decideResolution({ none: 0.9, a: 0.05 })
    expect(clear.action).toBe('new')
    if (clear.action === 'new') expect(clear.potentialMatchId).toBeNull()
    const close = decideResolution({ none: 0.48, a: 0.45 })
    expect(close.action).toBe('new')
    if (close.action === 'new') expect(close.potentialMatchId).toBe('a')
  })

  test('proper-name guard distinguishes names from epithets', () => {
    expect(isProperNameSurface('Marcos Gil', 'Marcos Gil')).toBe(true)
    expect(isProperNameSurface('el hombre del abrigo gris', null)).toBe(false)
    expect(
      isProperNameSurface(
        'El hombre del abrigo gris',
        'El hombre del abrigo gris',
      ),
    ).toBe(false)
    expect(isProperNameSurface('Marcos Gil', 'Marcos')).toBe(false)
  })

  test('entity summary word limit slices at a word boundary', () => {
    const words = Array.from({ length: 80 }, (_, i) => `w${i}`)
    const limited = enforceWordLimit(words.join(' '))
    expect(limited.truncated).toBe(true)
    expect(limited.text.split(/\s+/)).toHaveLength(60)
    expect(limited.text.endsWith('w59')).toBe(true)
    expect(enforceWordLimit('una frase corta').truncated).toBe(false)
  })
})

describe('pipeline 1->2->3 on the synthetic book', () => {
  test('drops invented/unverified, no near-tie merge, link only when confirmed, spoiler rules', async () => {
    const { db, bookId } = seed(CH)
    const { transports } = makeTransports()
    const results = await processRange(db, bookId, 1, 3, transports)
    expect(results[0]).toMatchObject({
      candidates: 3,
      dropped: 3,
      facts: 3,
      skippedFacts: 2,
    })
    expect(results[1]).toMatchObject({
      candidates: 3,
      dropped: 0,
      facts: 2,
      skippedFacts: 0,
    })
    expect(results[2]).toMatchObject({
      candidates: 3,
      dropped: 0,
      facts: 2,
      skippedFacts: 0,
    })

    // invented surface and unverified quote never entered the graph
    const lorena = db
      .query<{ n: number }, []>(
        "SELECT COUNT(*) AS n FROM mention WHERE surface LIKE '%Fantasma%'",
      )
      .get()
    expect(lorena?.n).toBe(0)
    const entityCount = db
      .query<{ n: number }, []>('SELECT COUNT(*) AS n FROM entity')
      .get()
    expect(entityCount?.n).toBe(3)
    expect(JSON.stringify(legendAt(db, bookId, 3))).not.toContain('Fantasma')

    // chapter 1: epithet is its own unresolved entity, potential match = Marcos Gil
    const legend1 = legendAt(db, bookId, 1)
    expect(legend1.entities).toHaveLength(3)
    const marcos1 = legend1.entities.find((e) => e.name === 'Marcos Gil')
    const jr1 = legend1.entities.find((e) => e.name === 'Marcos Gil Jr')
    const epithet1 = legend1.entities.find((e) => e.name === null)
    expect(marcos1).toBeDefined()
    expect(jr1).toBeDefined()
    expect(epithet1?.unresolved).toBe(true)
    expect(hasEpithet(epithet1?.aliases ?? [])).toBe(true)
    expect(epithet1?.potential_match).toBe(marcos1?.id)
    expect(hasEpithet(marcos1?.aliases ?? [])).toBe(false)

    // chapter 2: still apart (no merge on the near-tie scores)
    const legend2 = legendAt(db, bookId, 2)
    expect(legend2.entities).toHaveLength(3)
    const marcos2 = legend2.entities.find((e) => e.name === 'Marcos Gil')
    const epithet2 = legend2.entities.find((e) => e.name === null)
    expect(epithet2).toBeDefined()
    expect(hasEpithet(marcos2?.aliases ?? [])).toBe(false)

    // chapter 3: book confirms epithet = Marcos Gil; legend folds from here on
    const legend3 = legendAt(db, bookId, 3)
    expect(legend3.entities).toHaveLength(2)
    const marcos3 = legend3.entities.find((e) => e.name === 'Marcos Gil')
    const jr3 = legend3.entities.find((e) => e.name === 'Marcos Gil Jr')
    expect(hasEpithet(marcos3?.aliases ?? [])).toBe(true)
    expect(jr3).toBeDefined()
    const links = db
      .query<{ chapter_idx: number }, []>('SELECT chapter_idx FROM entity_link')
      .all()
    expect(links).toHaveLength(1)
    expect(links[0]?.chapter_idx).toBe(3)

    // spoiler = 3: stored with review flag, absent from the legend at its chapter
    const spoilerFact = db
      .query<{ spoiler_score: number; needs_review: number }, []>(
        "SELECT spoiler_score, needs_review FROM fact WHERE predicate LIKE '%hereda el secreto%'",
      )
      .get()
    expect(spoilerFact).toEqual({ spoiler_score: 3, needs_review: 1 })
    expect(jr3?.facts.map((f) => f.predicate)).not.toContain(
      'hereda el secreto',
    )
    expect(jr3?.facts.map((f) => f.predicate)).toContain('lee')

    // spoiler = 2: stored, flagged for review, still visible
    const secretFact = db
      .query<{ spoiler_score: number; needs_review: number }, []>(
        "SELECT spoiler_score, needs_review FROM fact WHERE predicate LIKE '%oculta un secreto%'",
      )
      .get()
    expect(secretFact).toEqual({ spoiler_score: 2, needs_review: 1 })
    expect(marcos1?.facts.map((f) => f.predicate)).toContain(
      'oculta un secreto',
    )

    // novelty-low fact skipped
    const lowNovelty = db
      .query<{ n: number }, []>(
        "SELECT COUNT(*) AS n FROM fact WHERE predicate LIKE '%respira%'",
      )
      .get()
    expect(lowNovelty?.n).toBe(0)

    // entity summaries never exceed 60 words (fake model returned 80)
    const summaries = db
      .query<{ summary: string }, []>('SELECT summary FROM entity_summary')
      .all()
    expect(summaries.length).toBeGreaterThan(0)
    for (const s of summaries) {
      expect(s.summary.split(/\s+/).filter(Boolean).length).toBeLessThanOrEqual(
        60,
      )
    }
    expect(
      summaries.some(
        (s) => s.summary.split(/\s+/).filter(Boolean).length === 60,
      ),
    ).toBe(true)

    // already processed chapters are skipped
    const again = await processChapter(db, bookId, 3, transports)
    expect(again.skipped).toBe(true)
  })

  test('metrics over the synthetic book are exact', async () => {
    const { db, bookId } = seed(CH)
    const { transports } = makeTransports()
    await processRange(db, bookId, 1, 3, transports)

    const labels1: ChapterLabels = {
      chapter: 1,
      people: [
        { key: 'epiteto', surfaces: ['el hombre del abrigo gris'] },
        { key: 'marcos', name: 'Marcos Gil', surfaces: ['Marcos Gil'] },
        {
          key: 'marcos-jr',
          name: 'Marcos Gil Jr',
          surfaces: ['Marcos Gil Jr'],
        },
      ],
    }
    const m1 = evaluateAt(db, bookId, labels1, 1)
    expect(m1).toMatchObject({
      recall: 1,
      detected: 3,
      labelled: 3,
      inventedNames: 0,
      falseMerges: 0,
      spoilerLeaks: 0,
      unresolvedEpithets: 3,
      factsWithValidQuote: 1,
      factsEmitted: 3,
    })

    const labels3: ChapterLabels = {
      chapter: 3,
      people: [
        {
          key: 'marcos',
          name: 'Marcos Gil',
          surfaces: ['Marcos Gil', 'el hombre del abrigo gris'],
        },
        {
          key: 'marcos-jr',
          name: 'Marcos Gil Jr',
          surfaces: ['Marcos Gil Jr'],
        },
      ],
    }
    const m3 = evaluateAt(db, bookId, labels3, 3)
    expect(m3).toMatchObject({
      recall: 1,
      detected: 2,
      labelled: 2,
      inventedNames: 0,
      falseMerges: 0,
      spoilerLeaks: 0,
      unresolvedEpithets: 2,
      factsWithValidQuote: 1,
      factsEmitted: 7,
    })
    const table = formatMetricsTable(m3)
    expect(table).toContain('>= 0.80')
    expect(table).toContain('PASS')
    expect(formatMetricsTable([m1, m3])).toContain('Capítulo 1')
  })

  test('metrics count a false merge and an invented name exactly', () => {
    const text =
      'Ana Ruiz y Anita Ruiz llegaron al puerto. El Inventado apareció al final.'
    const { db, bookId, chapterIds } = seed([text])
    const chapterId = chapterIds[0] ?? ''
    const span = (s: string) => {
      const start = text.indexOf(s)
      if (start < 0) throw new Error(`fixture surface missing: ${s}`)
      return { chapterId, surface: s, start, end: start + s.length }
    }
    const ana = createEntity(db, {
      bookId,
      kind: 'person',
      chapterIdx: 1,
      mention: span('Ana Ruiz'),
    })
    addName(db, { ...ana, chapterIdx: 1 })
    addMention(db, ana.entityId, span('Anita Ruiz'))
    const invented = createEntity(db, {
      bookId,
      kind: 'person',
      chapterIdx: 1,
      mention: span('El Inventado'),
    })
    addName(db, { ...invented, chapterIdx: 1 })

    const labels: ChapterLabels = {
      chapter: 1,
      people: [
        { key: 'ana', name: 'Ana Ruiz', surfaces: ['Ana Ruiz'] },
        { key: 'anita', name: 'Anita Ruiz', surfaces: ['Anita Ruiz'] },
      ],
    }
    const m = evaluateAt(db, bookId, labels, 1)
    expect(m).toMatchObject({
      recall: 1,
      detected: 2,
      labelled: 2,
      inventedNames: 1,
      falseMerges: 1,
      spoilerLeaks: 0,
      unresolvedEpithets: 0,
      factsWithValidQuote: 1,
      factsEmitted: 0,
    })
  })

  test('stage 1 context budget shrinks summaries/aliases, never the chapter', async () => {
    const names = Array.from({ length: 80 }, (_, i) => `Persona${i}`)
    const bigCh1 = names.map((n) => `${n} llegó al puerto.`).join(' ')
    const ch2 =
      'Marcos Gil llegó al puerto en el capítulo final y abrazó a su familia.'
    const { db, bookId, chapterIds } = seed([bigCh1, ch2])
    const chapterId1 = chapterIds[0] ?? ''
    for (const n of names) {
      const start = bigCh1.indexOf(n)
      const created = createEntity(db, {
        bookId,
        kind: 'person',
        chapterIdx: 1,
        mention: {
          chapterId: chapterId1,
          surface: n,
          start,
          end: start + n.length,
        },
      })
      addName(db, { ...created, chapterIdx: 1 })
      const summary = Array.from({ length: 60 }, (_, j) => `dato${j}`).join(' ')
      setEntitySummary(db, {
        entityId: created.entityId,
        chapterIdx: 1,
        summary,
      })
    }

    const handler = (req: LlmRequest): string => {
      const system =
        req.messages.find((m) => m.role === 'system')?.content ?? ''
      if (system.includes('[stage1-discover]')) {
        return JSON.stringify({ candidates: [], facts: [] })
      }
      if (system.includes('[stage3-compress]')) {
        return JSON.stringify({ chapter_summary: 'Sin cambios.', entities: [] })
      }
      return JSON.stringify({ scores: { none: 1 }, novelty: 1, spoiler: 0 })
    }
    const discover = recordingTransport(handler)
    const resolve = recordingTransport(handler)
    const compress = recordingTransport(handler)
    await processChapter(db, bookId, 2, {
      discover: discover.transport,
      resolve: resolve.transport,
      compress: compress.transport,
    })

    const stage1Call = discover.calls.find((c) =>
      c.messages.some((m) => m.content.includes('[stage1-discover]')),
    )
    expect(stage1Call).toBeDefined()
    const user = stage1Call?.messages.find((m) => m.role === 'user')
    const payload = JSON.parse(user?.content ?? '{}') as {
      chapter_text: string
      known_entities: { id: string; summary: string | null }[]
    }
    expect(payload.chapter_text).toBe(ch2)
    const budget = 6000 - estimateTokens(ch2)
    expect(
      estimateTokens(JSON.stringify(payload.known_entities)),
    ).toBeLessThanOrEqual(budget)
  })

  test('rebuildFrom with corrected answers removes the wrong fact and keeps annotations', async () => {
    const { db, bookId } = seed(CH)
    const wrong = makeTransports({ wrongBillete: true })
    await processRange(db, bookId, 1, 3, wrong.transports)
    const wrongCount = db
      .query<{ n: number }, []>(
        "SELECT COUNT(*) AS n FROM fact WHERE predicate LIKE '%billete falso%'",
      )
      .get()
    expect(wrongCount?.n).toBe(1)

    db.query(
      `INSERT INTO annotation (id, book_id, entity_surface, reader_chapter_idx, body, created_at)
       VALUES ('ann-1', ?, 'Marcos Gil', 1, 'nota del lector', 1)`,
    ).run(bookId)

    const correct = makeTransports()
    const rebuilt = await rebuildFrom(db, bookId, 1, correct.transports)
    expect(rebuilt.reprocessedTo).toBe(3)
    expect(rebuilt.results).toHaveLength(3)

    const wrongAfter = db
      .query<{ n: number }, []>(
        "SELECT COUNT(*) AS n FROM fact WHERE predicate LIKE '%billete falso%'",
      )
      .get()
    expect(wrongAfter?.n).toBe(0)
    const correctAfter = db
      .query<{ n: number }, []>(
        "SELECT COUNT(*) AS n FROM fact WHERE predicate = 'compró un billete'",
      )
      .get()
    expect(correctAfter?.n).toBe(1)
    const annotationCount = db
      .query<{ n: number }, []>('SELECT COUNT(*) AS n FROM annotation')
      .get()
    expect(annotationCount?.n).toBe(1)
    expect(legendAt(db, bookId, 3).entities).toHaveLength(2)
  })
})
