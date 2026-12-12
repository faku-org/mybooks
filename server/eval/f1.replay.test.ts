// Replays the recorded Marianela fixtures (never the API) and holds F1 to its
// thresholds. Skipped until fixtures are recorded, or when the EPUB (gitignored)
// is not on this machine.

import { expect, test } from 'bun:test'
import { existsSync } from 'node:fs'
import { openDb } from '../db/connection'
import { ReplayClient } from '../llm/fixtures'
import { loadLabels } from './labels'
import { scoreChapter, summarize } from './metrics'
import { ingestEpub, runStage1 } from './run-f1'

const ready =
  existsSync('data/books/marianela.epub') &&
  [1, 2, 3].every((n) => existsSync(`fixtures/llm/marianela/ch${n}/whole.json`))

test.skipIf(!ready)(
  'F1 thresholds hold on the recorded fixtures',
  async () => {
    const labels = await loadLabels('data/labels/marianela.jsonl')
    const db = openDb(':memory:')
    await ingestEpub(db, 'data/books/marianela.epub', 'marianela')
    const runs = await runStage1(db, new ReplayClient(), 'marianela', [1, 2, 3])
    const metrics = runs.map((r) => {
      const l = labels.find((x) => x.chapter === r.chapter)
      if (!l) throw new Error(`no labels for ${r.chapter}`)
      return scoreChapter(l, r.text, r.result)
    })
    expect(summarize(metrics).pass).toEqual({
      personRecall: true,
      inventedNames: true,
      factQuoteValid: true,
    })
  },
  60_000,
)
