import { describe, expect, test } from 'bun:test'
import { openDb } from '../db/connection'
import { legendAt } from '../db/reader-view'
import { insertBook, insertChapters } from '../db/writes'
import type { LlmClient, LlmRequest, LlmResponse } from '../llm/types'
import {
  buildContext,
  discover,
  DiscoveryError,
  estimateTokens,
  splitScenes,
  type KnownEntity,
} from './discover'
import { persistDiscovery } from './persist-discovery'

const USAGE = {
  promptTokens: 10,
  completionTokens: 5,
  reasoningTokens: 0,
  cacheHitTokens: 0,
}

/** Scripted client: answers come from a queue, requests are recorded. */
function fake(answers: string[]): LlmClient & { requests: LlmRequest[] } {
  const requests: LlmRequest[] = []
  return {
    requests,
    async complete(req): Promise<LlmResponse> {
      requests.push(req)
      const content = answers.shift()
      if (content === undefined) throw new Error('no scripted answer left')
      return { content, provider: 'fake', model: 'fake', usage: USAGE }
    },
  }
}

const TEXT = [
  'Era un hombre de mediana edad. El viajero se detuvo junto al río.',
  'Pablo, el ciego, caminaba despacio. La Nela cantaba en la loma.',
  'Teodoro Golfín pagó la cuenta sin decir nada.',
].join('\n\n')

const GOOD = JSON.stringify({
  candidates: [
    {
      surface: 'el viajero',
      kind: 'person',
      quote: 'El viajero se detuvo junto al río',
      declared_name: null,
    },
    {
      surface: 'Teodoro Golfín',
      kind: 'person',
      quote: 'Teodoro Golfín pagó la cuenta',
      declared_name: 'Teodoro Golfín',
    },
    {
      surface: 'Don Inventado',
      kind: 'person',
      quote: 'Don Inventado entró en la sala',
      declared_name: 'Don Inventado',
    },
    {
      surface: 'la Nela',
      kind: 'person',
      quote: 'La Nela cantaba en la loma',
      declared_name: 'Marianela',
    },
  ],
  facts: [
    {
      subject_surface: 'Teodoro Golfín',
      kind: 'action',
      predicate: 'paga',
      object_surface: null,
      value: 'la cuenta',
      quote: 'Teodoro Golfín pagó la cuenta sin decir nada',
    },
    {
      subject_surface: 'el viajero',
      kind: 'action',
      predicate: 'mata',
      object_surface: null,
      value: null,
      quote: 'el viajero mató al posadero',
    },
    {
      subject_surface: 'Fulano',
      kind: 'attribute',
      predicate: 'es',
      object_surface: null,
      value: null,
      quote: 'Pablo, el ciego, caminaba despacio',
    },
  ],
})

describe('discover', () => {
  test('verifier drops invented surfaces, quotes, names and orphan facts', async () => {
    const r = await discover(fake([GOOD]), {
      chapter: 1,
      text: TEXT,
      known: [],
      fixtureKey: 'x/ch1',
    })
    expect(r.candidates.map((c) => c.surface)).toEqual([
      'el viajero',
      'la Nela',
      'Teodoro Golfín',
    ])
    expect(r.stats.candidatesEmitted).toBe(4)
    expect(r.stats.candidatesVerified).toBe(3)
    // the invented declared name is cleared, the candidate survives
    expect(
      r.candidates.find((c) => c.surface === 'la Nela')?.declaredName,
    ).toBeNull()
    expect(r.stats.declaredNamesDropped).toBe(1)
    expect(r.facts.map((f) => f.predicate)).toEqual(['paga'])
    expect(r.stats.factsEmitted).toBe(3)
    expect(r.dropped.map((d) => d.reason).sort()).toEqual([
      'quote not in chapter',
      'quote not in chapter',
      'subject is not a verified candidate',
    ])
  })

  test('invalid JSON retries split by scenes and merges the parts', async () => {
    const half = (surface: string, quote: string) =>
      JSON.stringify({
        candidates: [{ surface, kind: 'person', quote, declared_name: null }],
        facts: [],
      })
    const llm = fake([
      '{not json',
      half('el viajero', 'El viajero se detuvo junto al río'),
      half('Teodoro Golfín', 'Teodoro Golfín pagó la cuenta'),
    ])
    const r = await discover(llm, {
      chapter: 1,
      text: TEXT,
      known: [],
      fixtureKey: 'x/ch1',
    })
    expect(r.stats.splits).toBe(1)
    expect(r.stats.calls).toBe(3)
    expect(llm.requests.map((q) => q.key)).toEqual([
      'x/ch1/whole',
      'x/ch1/scene-0',
      'x/ch1/scene-1',
    ])
    expect(r.candidates.map((c) => c.surface)).toEqual([
      'el viajero',
      'Teodoro Golfín',
    ])
  })

  test('a contract violation counts as invalid output; gives up at the depth limit', async () => {
    const bad = JSON.stringify({ candidates: [{ surface: 'x' }], facts: [] })
    await expect(
      discover(fake([bad, bad, bad, bad, bad, bad, bad]), {
        chapter: 1,
        text: TEXT,
        known: [],
        fixtureKey: 'x/ch1',
      }),
    ).rejects.toBeInstanceOf(DiscoveryError)
  })

  test('accepts JSON wrapped in a code fence', async () => {
    const r = await discover(
      fake(['```json\n{"candidates":[],"facts":[]}\n```']),
      { chapter: 1, text: TEXT, known: [], fixtureKey: 'x/ch1' },
    )
    expect(r.candidates).toEqual([])
  })

  test('the input hash ignores known entities (ids are volatile) but not the text', async () => {
    const a = fake(['{"candidates":[],"facts":[]}'])
    const b = fake(['{"candidates":[],"facts":[]}'])
    const known: KnownEntity = {
      id: 'E1',
      name: 'Pablo',
      aliases: [],
      summary: null,
    }
    await discover(a, {
      chapter: 2,
      text: TEXT,
      known: [known],
      fixtureKey: 'k',
    })
    await discover(b, { chapter: 2, text: TEXT, known: [], fixtureKey: 'k' })
    expect(a.requests[0]?.inputHash).toBe(b.requests[0]?.inputHash)
    expect(a.requests[0]?.user).toContain('E1')
  })
})

describe('buildContext', () => {
  const many = (n: number): KnownEntity[] =>
    Array.from({ length: n }, (_, i) => ({
      id: `01ABCDEFGHJKMNPQRSTVWXYZ${String(i).padStart(2, '0')}`,
      name: `Personaje número ${i}`,
      aliases: ['el uno', 'el otro', 'aquel señor', 'la señora', 'el mozo'],
      summary:
        'Una frase de resumen que ocupa lugar en el prompt, bastante larga.',
    }))

  test('stays within the 6000-token budget however big the graph is', () => {
    for (const n of [5, 100, 1000, 5000]) {
      const c = buildContext(many(n))
      expect(estimateTokens(c.text)).toBeLessThanOrEqual(6000)
      expect(c.tokens).toBeLessThanOrEqual(6000)
    }
  })

  test('small graphs keep summaries and aliases', () => {
    const c = buildContext(many(2))
    expect(c.text).toContain('Una frase de resumen')
    expect(c.text).toContain('aquel señor')
  })

  test('compresses before dropping entities', () => {
    const c = buildContext(many(120))
    expect(c.text.split('\n').length).toBe(120)
    expect(c.text).not.toContain('Una frase de resumen')
  })
})

describe('splitScenes', () => {
  test('splits at paragraph breaks and loses nothing', () => {
    const parts = splitScenes(TEXT, 2)
    expect(parts.length).toBe(2)
    expect(parts.join('\n\n')).toBe(TEXT)
  })
  test('a single paragraph cannot be split', () => {
    expect(splitScenes('un solo párrafo', 2)).toEqual(['un solo párrafo'])
  })
})

describe('persistDiscovery', () => {
  test('one unresolved entity per verified surface, firewall holds', async () => {
    const db = openDb(':memory:')
    const bookId = insertBook(db, {
      slug: 't',
      title: 'T',
      author: null,
      sha256: 'abc',
    })
    insertChapters(db, bookId, [
      { ord: 0, idx: 1, title: '1', text: 'Un hombre. El viajero llegó.' },
      { ord: 1, idx: 2, title: '2', text: TEXT },
    ])
    const rows = db
      .query<{ id: string; idx: number }, []>('SELECT id, idx FROM chapter')
      .all()
    const ch2 = rows.find((c) => c.idx === 2)?.id ?? ''
    const r2 = await discover(fake([GOOD]), {
      chapter: 2,
      text: TEXT,
      known: [],
      fixtureKey: 'x/ch2',
    })
    const report = persistDiscovery(db, { id: bookId }, { id: ch2, idx: 2 }, r2)
    expect(report).toMatchObject({ entities: 3, facts: 1, factsSkipped: 0 })

    const at2 = legendAt(db, bookId, 2)
    expect(at2.entities.length).toBe(3)
    expect(at2.entities.every((e) => e.unresolved && e.first_seen === 2)).toBe(
      true,
    )
    expect(
      at2.entities.find((e) => e.name === 'Teodoro Golfín')?.facts.length,
    ).toBe(1)
    // nothing revealed in chapter 2 is visible to a reader on chapter 1
    expect(legendAt(db, bookId, 1).entities).toEqual([])
    const processed = db
      .query<{ processed_at: number | null }, [string]>(
        'SELECT processed_at FROM chapter WHERE id = ?',
      )
      .get(ch2)
    expect(processed?.processed_at).not.toBeNull()
  })
})
