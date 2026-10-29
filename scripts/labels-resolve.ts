// Resolves a labels file against an ingested book and reports every surface.
//   bun run scripts/labels-resolve.ts <slug> [labels.jsonl]
// Exits 1 if any labelled surface does not occur in its chapter.

import { openDb } from '../server/db/connection'
import { bookBySlug, chapterByIdx } from '../server/db/queries'
import { loadLabels, resolveChapter } from '../server/eval/labels'

const slug = Bun.argv[2]
if (!slug) {
  console.error(
    'usage: bun run scripts/labels-resolve.ts <slug> [labels.jsonl]',
  )
  process.exit(1)
}
const path = Bun.argv[3] ?? `data/labels/${slug}.jsonl`
const db = openDb()
const book = bookBySlug(db, slug)
if (!book) {
  console.error(`book not found: ${slug}`)
  process.exit(1)
}

let failed = false
for (const labels of await loadLabels(path)) {
  const chapter = chapterByIdx(db, book.id, labels.chapter)
  if (!chapter) {
    console.error(`chapter ${labels.chapter} not ingested`)
    process.exit(1)
  }
  const r = resolveChapter(labels, chapter.text)
  console.log(`\n# chapter ${labels.chapter} — ${r.spans.length} spans`)
  for (const [k, n] of r.counts) {
    const [key, surface] = k.split('\t')
    console.log(
      `  ${n === 0 ? '!!' : '  '} ${String(n).padStart(3)}  ${key?.padEnd(13)} ${surface}`,
    )
  }
  if (r.missing.length > 0) failed = true
}
process.exit(failed ? 1 : 0)
