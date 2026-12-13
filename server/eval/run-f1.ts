// Runs stage 1 over the first chapters of a book, in order, persisting each
// chapter so the next one sees it as known context. Used by the fixture
// recorder, the eval script and the replay test.

import type { Database } from 'bun:sqlite'
import { bookBySlug, chapterByIdx } from '../db/queries'
import { insertBook, insertChapters } from '../db/writes'
import { parseEpub } from '../ingest/epub'
import type { LlmClient } from '../llm/types'
import { discover, type DiscoveryResult } from '../pipeline/discover'
import { knownBefore, persistDiscovery } from '../pipeline/persist-discovery'

export interface ChapterRun {
  chapter: number
  text: string
  result: DiscoveryResult
}

export async function ingestEpub(
  db: Database,
  path: string,
  slug: string,
): Promise<string> {
  const parsed = await parseEpub(
    new Uint8Array(await Bun.file(path).arrayBuffer()),
  )
  return db.transaction(() => {
    const id = insertBook(db, {
      slug,
      title: parsed.title,
      author: parsed.author,
      sha256: parsed.sha256,
    })
    insertChapters(db, id, parsed.chapters)
    return id
  })()
}

export async function runStage1(
  db: Database,
  llm: LlmClient,
  slug: string,
  chapters: number[],
): Promise<ChapterRun[]> {
  const book = bookBySlug(db, slug)
  if (!book) throw new Error(`book not found: ${slug}`)
  const runs: ChapterRun[] = []
  for (const n of chapters) {
    const ch = chapterByIdx(db, book.id, n)
    if (!ch || ch.idx === null) throw new Error(`chapter ${n} not found`)
    const result = await discover(llm, {
      chapter: n,
      text: ch.text,
      known: knownBefore(db, book.id, n),
      fixtureKey: `${slug}/ch${n}`,
    })
    persistDiscovery(db, book, { id: ch.id, idx: n }, result)
    runs.push({ chapter: n, text: ch.text, result })
  }
  return runs
}
