import { beforeEach, describe, expect, test } from 'bun:test'
import type { Database } from 'bun:sqlite'
import { openDb } from './connection'
import { legendAt } from './reader-view'
import {
  addFact,
  addLink,
  addMention,
  addName,
  createEntity,
  insertBook,
  insertChapters,
  setEntitySummary,
  UnverifiedSpanError,
} from './writes'

const CH = [
  'Era un hombre de mediana edad. El viajero se detuvo junto al río.',
  'El viajero se llamaba Teodoro Golfín. Pablo lo guió por la mina.',
  'Carlos Golfín recibió a su hermano. Teodoro sonrió.',
]

function span(text: string, s: string, from = 0) {
  const start = text.indexOf(s, from)
  if (start < 0) throw new Error(`fixture: "${s}" not found`)
  return { start, end: start + s.length }
}

let db: Database
let bookId: string
let chapterIds: string[]

function mention(i: number, surface: string, from = 0) {
  const text = CH[i - 1] ?? ''
  return {
    chapterId: chapterIds[i - 1] ?? '',
    surface,
    ...span(text, surface, from),
  }
}

// Ch1: unnamed "el viajero". Ch2: named Teodoro Golfín, the epithet is linked,
// Pablo appears. Ch3: Carlos Golfín appears, Teodoro's summary changes.
function seed() {
  db = openDb(':memory:')
  bookId = insertBook(db, {
    slug: 'test',
    title: 'Test',
    author: null,
    sha256: 'x',
  })
  insertChapters(db, bookId, [
    { ord: 0, idx: null, title: 'Portada', text: 'Portada' },
    ...CH.map((text, i) => ({ ord: i + 1, idx: i + 1, title: null, text })),
  ])
  chapterIds = db
    .query<{ id: string }, [string]>(
      'SELECT id FROM chapter WHERE book_id = ? AND idx IS NOT NULL ORDER BY idx',
    )
    .all(bookId)
    .map((r) => r.id)

  const viajero = createEntity(db, {
    bookId,
    kind: 'person',
    chapterIdx: 1,
    mention: mention(1, 'El viajero'),
    unresolved: true,
  })
  addFact(db, {
    bookId,
    entityId: viajero.entityId,
    chapterId: chapterIds[0] ?? '',
    kind: 'action',
    predicate: 'se detiene',
    value: 'junto al río',
    quote: 'se detuvo junto al río',
    ...span(CH[0] ?? '', 'se detuvo junto al río'),
  })

  const teodoro = createEntity(db, {
    bookId,
    kind: 'person',
    chapterIdx: 2,
    mention: mention(2, 'Teodoro Golfín'),
  })
  addName(db, { ...teodoro, chapterIdx: 2 })
  addMention(db, viajero.entityId, mention(2, 'El viajero'))
  addLink(db, {
    fromId: viajero.entityId,
    toId: teodoro.entityId,
    chapterIdx: 2,
  })
  setEntitySummary(db, {
    entityId: teodoro.entityId,
    chapterIdx: 2,
    summary: 'Viajero perdido.',
  })

  const pablo = createEntity(db, {
    bookId,
    kind: 'person',
    chapterIdx: 2,
    mention: mention(2, 'Pablo'),
  })
  addName(db, { ...pablo, chapterIdx: 2 })

  const carlos = createEntity(db, {
    bookId,
    kind: 'person',
    chapterIdx: 3,
    mention: mention(3, 'Carlos Golfín'),
  })
  addName(db, { ...carlos, chapterIdx: 3 })
  addMention(db, teodoro.entityId, mention(3, 'Teodoro'))
  setEntitySummary(db, {
    entityId: teodoro.entityId,
    chapterIdx: 3,
    summary: 'Hermano de Carlos.',
  })
  addFact(db, {
    bookId,
    entityId: carlos.entityId,
    chapterId: chapterIds[2] ?? '',
    kind: 'relation',
    predicate: 'hermano de',
    objectEntityId: teodoro.entityId,
    quote: 'recibió a su hermano',
    ...span(CH[2] ?? '', 'recibió a su hermano'),
  })
  addFact(db, {
    bookId,
    entityId: pablo.entityId,
    chapterId: chapterIds[1] ?? '',
    kind: 'action',
    predicate: 'guía',
    quote: 'lo guió por la mina',
    spoilerScore: 3,
    ...span(CH[1] ?? '', 'lo guió por la mina'),
  })
}

describe('legendAt — spoiler firewall', () => {
  beforeEach(seed)

  test('chapter 1 shows only the unnamed traveller', () => {
    const l = legendAt(db, bookId, 1)
    expect(l.entities).toHaveLength(1)
    const [e] = l.entities
    expect(e?.name).toBeNull()
    expect(e?.unresolved).toBe(true)
    expect(e?.aliases).toEqual(['El viajero'])
    expect(e?.last_seen).toBe(1)
    expect(e?.summary).toBeNull()
    expect(JSON.stringify(l)).not.toContain('Teodoro')
    expect(JSON.stringify(l)).not.toContain('Golfín')
  })

  test('chapter 2 folds the epithet into Teodoro Golfín', () => {
    const l = legendAt(db, bookId, 2)
    const names = l.entities.map((e) => e.name)
    expect(names).toEqual(['Teodoro Golfín', 'Pablo'])
    const t = l.entities[0]
    expect(t?.first_seen).toBe(1)
    expect(t?.aliases).toEqual(['El viajero'])
    expect(t?.summary).toBe('Viajero perdido.')
    expect(t?.facts.map((f) => f.predicate)).toEqual(['se detiene'])
    expect(JSON.stringify(l)).not.toContain('Carlos')
  })

  test('max spoiler score facts are never shown', () => {
    for (const n of [2, 3]) {
      const pablo = legendAt(db, bookId, n).entities.find(
        (e) => e.name === 'Pablo',
      )
      expect(pablo?.facts).toEqual([])
    }
  })

  test('chapter 3 shows the newest summary and Carlos', () => {
    const l = legendAt(db, bookId, 3)
    const t = l.entities.find((e) => e.name === 'Teodoro Golfín')
    const c = l.entities.find((e) => e.name === 'Carlos Golfín')
    expect(t?.summary).toBe('Hermano de Carlos.')
    expect(t?.last_seen).toBe(3)
    expect(c?.facts[0]?.object).toBe(t?.id ?? '')
  })

  test('nothing revealed after N leaks into the view at N', () => {
    for (let n = 1; n <= CH.length; n++) {
      const l = legendAt(db, bookId, n)
      for (const e of l.entities) {
        expect(e.first_seen).toBeLessThanOrEqual(n)
        expect(e.last_seen).toBeLessThanOrEqual(n)
        for (const f of e.facts) expect(f.chapter).toBeLessThanOrEqual(n)
      }
      const later = CH.slice(n).join(' ')
      const json = JSON.stringify(l)
      for (const word of ['Carlos', 'Teodoro', 'Pablo', 'hermano']) {
        const firstChapter = CH.findIndex((t) => t.includes(word)) + 1
        if (firstChapter > n && later.includes(word)) {
          expect(json).not.toContain(word)
        }
      }
    }
  })
})

describe('writes — verified invariant', () => {
  beforeEach(seed)

  test('a mention whose span does not hold the surface is refused', () => {
    expect(() =>
      createEntity(db, {
        bookId,
        kind: 'person',
        chapterIdx: 1,
        mention: {
          chapterId: chapterIds[0] ?? '',
          surface: 'Marcos',
          start: 0,
          end: 6,
        },
      }),
    ).toThrow(UnverifiedSpanError)
    const count = db
      .query<{ n: number }, []>('SELECT COUNT(*) AS n FROM entity')
      .get()
    expect(count?.n).toBe(4)
  })

  test('the schema itself rejects verified = 0', () => {
    expect(() =>
      db
        .query(
          `INSERT INTO mention (id, entity_id, chapter_id, surface, start_offset,
             end_offset, verified) VALUES ('x', 'y', 'z', 's', 0, 1, 0)`,
        )
        .run(),
    ).toThrow()
  })
})
