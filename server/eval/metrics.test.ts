import { expect, test } from 'bun:test'
import type { LlmClient } from '../llm/types'
import { discover } from '../pipeline/discover'
import type { ChapterLabels } from './labels'
import { scoreChapter, summarize } from './metrics'

const TEXT =
  'El viajero llegó. Pablo, el ciego, esperaba. Teodoro Golfín pagó la cuenta.'

const labels: ChapterLabels = {
  chapter: 1,
  people: [
    {
      key: 'teodoro',
      name: 'Teodoro Golfín',
      surfaces: ['Teodoro Golfín', 'el viajero'],
    },
    { key: 'pablo', name: 'Pablo', surfaces: ['Pablo', 'el ciego'] },
  ],
}

function llm(content: object): LlmClient {
  return {
    async complete() {
      return {
        content: JSON.stringify(content),
        provider: 'fake',
        model: 'f',
        usage: {
          promptTokens: 0,
          completionTokens: 0,
          reasoningTokens: 0,
          cacheHitTokens: 0,
        },
      }
    },
  }
}

const cand = (surface: string, quote: string) => ({
  surface,
  kind: 'person',
  quote,
  declared_name: null,
})

test('recall counts labelled people detected; misses are listed', async () => {
  const r = await discover(
    llm({
      candidates: [
        cand('el viajero', 'El viajero llegó'),
        cand('Fantasma', 'Fantasma apareció'),
      ],
      facts: [],
    }),
    { chapter: 1, text: TEXT, known: [], fixtureKey: 'k' },
  )
  const m = scoreChapter(labels, TEXT, r)
  expect(m.peopleDetected).toBe(1)
  expect(m.missed.map((x) => x.key)).toEqual(['pablo'])
  expect(m.droppedCandidates).toBe(1)
  expect(m.inventedNames).toBe(0)
  const s = summarize([m])
  expect(s.personRecall).toBe(0.5)
  expect(s.pass.personRecall).toBe(false)
  expect(s.pass.inventedNames).toBe(true)
})

test('all people found and valid quotes pass every threshold', async () => {
  const r = await discover(
    llm({
      candidates: [
        cand('el viajero', 'El viajero llegó'),
        cand('el ciego', 'Pablo, el ciego, esperaba'),
      ],
      facts: [
        {
          subject_surface: 'el ciego',
          kind: 'action',
          predicate: 'espera',
          quote: 'Pablo, el ciego, esperaba',
        },
      ],
    }),
    { chapter: 1, text: TEXT, known: [], fixtureKey: 'k' },
  )
  const s = summarize([scoreChapter(labels, TEXT, r)])
  expect(s.personRecall).toBe(1)
  expect(s.factQuoteValid).toBe(1)
  expect(s.allPass).toBe(true)
})
