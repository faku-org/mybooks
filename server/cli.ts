#!/usr/bin/env bun
// mybooks CLI. Usage:
//   bun run server/cli.ts ingest <file.epub> --slug <slug> [--skip 0,3] [--keep 2]
//   bun run server/cli.ts chapters <slug>
//   bun run server/cli.ts text <slug> <idx>
//   bun run server/cli.ts state <slug> <idx>
//   bun run server/cli.ts discover <slug> <idx> [--dry]

import { parseArgs } from 'node:util'
import { openDb } from './db/connection'
import { legendAt } from './db/reader-view'
import { bookBySlug, chapterByIdx, listChapters } from './db/queries'
import { insertBook, insertChapters } from './db/writes'
import { EpubError, parseEpub } from './ingest/epub'
import { OpenAiCompatClient } from './llm/openai-compat'
import { LlmError } from './llm/types'
import { formatCost } from './llm/cost'
import { discover, DiscoveryError } from './pipeline/discover'
import { knownBefore, persistDiscovery } from './pipeline/persist-discovery'

const { positionals, values } = parseArgs({
  args: Bun.argv.slice(2),
  allowPositionals: true,
  options: {
    slug: { type: 'string' },
    skip: { type: 'string' },
    keep: { type: 'string' },
    db: { type: 'string' },
    dry: { type: 'boolean' },
  },
})

const [cmd, ...rest] = positionals

function fail(msg: string): never {
  console.error(msg)
  process.exit(1)
}

function nums(s: string | undefined): number[] | undefined {
  return s ? s.split(',').map((n) => Number.parseInt(n, 10)) : undefined
}

function slugify(s: string): string {
  return s
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
}

const db = openDb(values.db)

function requireBook(slug: string | undefined) {
  if (!slug) fail('missing <slug>')
  const book = bookBySlug(db, slug)
  if (!book) fail(`book not found: ${slug}`)
  return book
}

switch (cmd) {
  case 'ingest': {
    const path = rest[0] ?? fail('missing <file.epub>')
    const file = Bun.file(path)
    if (!(await file.exists())) fail(`file not found: ${path}`)
    try {
      const parsed = await parseEpub(new Uint8Array(await file.arrayBuffer()), {
        skip: nums(values.skip),
        keep: nums(values.keep),
      })
      const slug = values.slug ?? slugify(parsed.title)
      const bookId = db.transaction(() => {
        const id = insertBook(db, {
          slug,
          title: parsed.title,
          author: parsed.author,
          sha256: parsed.sha256,
        })
        insertChapters(db, id, parsed.chapters)
        return id
      })()
      const body = parsed.chapters.filter((c) => c.idx !== null).length
      console.log(
        `${slug} (${bookId}): ${parsed.chapters.length} sections, ${body} chapters`,
      )
    } catch (e) {
      if (e instanceof EpubError) fail(e.message)
      if (e instanceof Error && e.message.includes('UNIQUE')) {
        fail('book already ingested (same slug or same EPUB)')
      }
      throw e
    }
    break
  }
  case 'chapters': {
    const book = requireBook(rest[0])
    for (const c of listChapters(db, book.id)) {
      const words = c.text.split(/\s+/).length
      console.log(
        `${String(c.ord).padStart(3)}  ${c.idx === null ? 'skip' : String(c.idx).padStart(4)}  ${String(words).padStart(6)}w  ${c.title ?? ''}`,
      )
    }
    break
  }
  case 'text': {
    const book = requireBook(rest[0])
    const c = chapterByIdx(db, book.id, Number(rest[1]))
    if (!c) fail(`chapter not found: ${rest[1]}`)
    console.log(c.text)
    break
  }
  case 'state': {
    const book = requireBook(rest[0])
    const n = Number(rest[1])
    if (!Number.isInteger(n) || n < 1) fail('chapter must be an integer >= 1')
    console.log(JSON.stringify(legendAt(db, book.id, n), null, 2))
    break
  }
  case 'discover': {
    const book = requireBook(rest[0])
    const n = Number(rest[1])
    if (!Number.isInteger(n) || n < 1) fail('chapter must be an integer >= 1')
    const ch = chapterByIdx(db, book.id, n)
    if (!ch) fail(`chapter not found: ${rest[1]}`)
    if (!values.dry) {
      if (ch.processed_at !== null) {
        fail(
          `chapter ${n} already processed (use --dry to rerun without writing)`,
        )
      }
      const prev = n > 1 ? chapterByIdx(db, book.id, n - 1) : null
      if (n > 1 && prev?.processed_at == null) {
        fail(`chapter ${n - 1} is not processed: chapters go in order`)
      }
    }
    try {
      const result = await discover(new OpenAiCompatClient(), {
        chapter: n,
        text: ch.text,
        known: knownBefore(db, book.id, n),
        fixtureKey: `${book.slug}/ch${n}`,
      })
      const artifact = `data/discovery/${book.slug}/ch${n}.json`
      await Bun.write(
        artifact,
        `${JSON.stringify(result, null, 2)}
`,
      )
      const persisted = values.dry
        ? null
        : persistDiscovery(db, book, { id: ch.id, idx: n }, result)
      const s = result.stats
      console.log(
        JSON.stringify(
          {
            chapter: n,
            candidates: `${s.candidatesVerified}/${s.candidatesEmitted}`,
            facts: `${s.factsVerified}/${s.factsEmitted}`,
            dropped: result.dropped.length,
            calls: s.calls,
            splits: s.splits,
            persisted,
            artifact,
          },
          null,
          2,
        ),
      )
      console.error(formatCost(s.usage))
    } catch (e) {
      if (e instanceof DiscoveryError || e instanceof LlmError) fail(e.message)
      throw e
    }
    break
  }
  default:
    fail('usage: mybooks <ingest|chapters|text|state|discover> ...')
}
