// Per-book translation cache: `<bookDir>/translate.db` (docs/translation.md).
// The Markdown files are the human view; this table is the resumable cache.
// Own DDL on purpose: the translation module never touches the canon DB.

import { createHash } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { Database } from 'bun:sqlite'

export const PROMPT_VERSION = 't1-v1'

export type TranslationStatus = 'auto' | 'manual' | 'failed'

export interface TranslationRow {
  bookId: string
  lang: string
  blockId: string
  srcHash: string
  text: string
  status: TranslationStatus
  promptVersion: string
  error: string | null
  updatedAt: number
}

export interface UpsertBlockInput {
  bookId: string
  lang: string
  blockId: string
  srcHash: string
  text: string
  status: TranslationStatus
  promptVersion: string
  error?: string | null
}

export function srcHashOf(text: string): string {
  return createHash('sha256').update(text).digest('hex')
}

const DDL = `CREATE TABLE IF NOT EXISTS translation_block (
  book_id TEXT,
  lang TEXT,
  block_id TEXT,
  src_hash TEXT,
  text TEXT,
  status TEXT CHECK(status IN ('auto','manual','failed')),
  prompt_version TEXT,
  error TEXT,
  updated_at INTEGER,
  PRIMARY KEY(book_id, lang, block_id)
)`

export function openStore(dir: string): Database {
  mkdirSync(dir, { recursive: true })
  const store = new Database(join(dir, 'translate.db'))
  store.run(DDL)
  return store
}

interface Row {
  book_id: string
  lang: string
  block_id: string
  src_hash: string
  text: string
  status: TranslationStatus
  prompt_version: string
  error: string | null
  updated_at: number
}

function toRow(r: Row): TranslationRow {
  return {
    bookId: r.book_id,
    lang: r.lang,
    blockId: r.block_id,
    srcHash: r.src_hash,
    text: r.text,
    status: r.status,
    promptVersion: r.prompt_version,
    error: r.error,
    updatedAt: r.updated_at,
  }
}

export function getBlock(
  store: Database,
  bookId: string,
  lang: string,
  blockId: string,
): TranslationRow | null {
  const row = store
    .query(
      'SELECT * FROM translation_block WHERE book_id = ? AND lang = ? AND block_id = ?',
    )
    .get(bookId, lang, blockId) as Row | null
  return row ? toRow(row) : null
}

export function upsertBlock(store: Database, input: UpsertBlockInput): void {
  store
    .query(
      `INSERT INTO translation_block
         (book_id, lang, block_id, src_hash, text, status, prompt_version, error, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(book_id, lang, block_id) DO UPDATE SET
         src_hash = excluded.src_hash,
         text = excluded.text,
         status = excluded.status,
         prompt_version = excluded.prompt_version,
         error = excluded.error,
         updated_at = excluded.updated_at`,
    )
    .run(
      input.bookId,
      input.lang,
      input.blockId,
      input.srcHash,
      input.text,
      input.status,
      input.promptVersion,
      input.error ?? null,
      Date.now(),
    )
}

/** All rows for a language, optionally narrowed to one book. */
export function listBlocks(
  store: Database,
  lang: string,
  bookId?: string,
): TranslationRow[] {
  const rows = (
    bookId
      ? store
          .query(
            'SELECT * FROM translation_block WHERE lang = ? AND book_id = ? ORDER BY block_id',
          )
          .all(lang, bookId)
      : store
          .query(
            'SELECT * FROM translation_block WHERE lang = ? ORDER BY block_id',
          )
          .all(lang)
  ) as Row[]
  return rows.map(toRow)
}
