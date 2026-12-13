// Pipeline orchestration: discover -> resolve -> compress, one chapter at a
// time, in reading order. Chapter N only ever sees what chapters < N built.

import type { Database } from 'bun:sqlite'
import type { LlmTransport } from '../llm/client'
import { knownEntitiesBefore } from '../db/eval-queries'
import { chapterByIdx, listChapters } from '../db/queries'
import { deletePipelineFrom, markProcessed } from '../db/writes'
import { compressChapter } from './compress'
import { discoverChapter } from './discover'
import { resolveDiscoveries } from './resolve'

export interface PipelineTransports {
  discover: LlmTransport
  resolve: LlmTransport
  compress: LlmTransport
}

export interface ProcessChapterResult {
  chapterIdx: number
  skipped: boolean
  candidates: number
  dropped: number
  droppedCandidates: number
  droppedFacts: number
  facts: number
  skippedFacts: number
  factsSkippedNovelty: number
  factsSkippedUnresolvable: number
}

export interface ProcessOptions {
  force?: boolean
}

function emptyResult(
  chapterIdx: number,
  skipped: boolean,
): ProcessChapterResult {
  return {
    chapterIdx,
    skipped,
    candidates: 0,
    dropped: 0,
    droppedCandidates: 0,
    droppedFacts: 0,
    facts: 0,
    skippedFacts: 0,
    factsSkippedNovelty: 0,
    factsSkippedUnresolvable: 0,
  }
}

export async function processChapter(
  db: Database,
  bookId: string,
  idx: number,
  transports: PipelineTransports,
  opts: ProcessOptions = {},
): Promise<ProcessChapterResult> {
  const chapter = chapterByIdx(db, bookId, idx)
  if (!chapter || chapter.idx === null) {
    throw new Error(`chapter ${idx} not found for book ${bookId}`)
  }
  if (chapter.processed_at !== null && !opts.force) {
    return emptyResult(idx, true)
  }
  if (opts.force && chapter.processed_at !== null) {
    // Re-running one chapter in isolation truncates everything revealed at
    // or after it; use rebuildFrom when later chapters must be redone too.
    deletePipelineFrom(db, bookId, idx)
  }

  const known = knownEntitiesBefore(db, bookId, idx)
  const discovered = await discoverChapter(
    transports.discover,
    chapter.text,
    known,
  )
  const resolved = await resolveDiscoveries({
    db,
    bookId,
    chapterId: chapter.id,
    chapterIdx: idx,
    discovered,
    known,
    transport: transports.resolve,
  })
  const changedEntityIds = [
    ...new Set(resolved.resolutions.map((r) => r.entityId)),
  ]
  await compressChapter(transports.compress, db, bookId, idx, changedEntityIds)
  markProcessed(db, chapter.id)

  return {
    chapterIdx: idx,
    skipped: false,
    candidates: discovered.candidates.length,
    dropped: discovered.droppedCandidates + discovered.droppedFacts,
    droppedCandidates: discovered.droppedCandidates,
    droppedFacts: discovered.droppedFacts,
    facts: resolved.factsWritten,
    skippedFacts:
      resolved.factsSkippedNovelty + resolved.factsSkippedUnresolvable,
    factsSkippedNovelty: resolved.factsSkippedNovelty,
    factsSkippedUnresolvable: resolved.factsSkippedUnresolvable,
  }
}

export async function processRange(
  db: Database,
  bookId: string,
  fromIdx: number,
  toIdx: number,
  transports: PipelineTransports,
  opts: ProcessOptions = {},
): Promise<ProcessChapterResult[]> {
  const results: ProcessChapterResult[] = []
  for (let idx = fromIdx; idx <= toIdx; idx++) {
    results.push(await processChapter(db, bookId, idx, transports, opts))
  }
  return results
}

export interface RebuildResult {
  fromIdx: number
  /** Last chapter that had been processed before the rebuild (0 = none). */
  reprocessedTo: number
  results: ProcessChapterResult[]
}

/**
 * Delete all pipeline data revealed at chapters >= fromIdx and reprocess
 * forward, in order, up to the previously processed chapter. Reader
 * annotations are untouched.
 */
export async function rebuildFrom(
  db: Database,
  bookId: string,
  fromIdx: number,
  transports: PipelineTransports,
): Promise<RebuildResult> {
  const processedIdxs = listChapters(db, bookId)
    .filter((c) => c.processed_at !== null && c.idx !== null)
    .map((c) => c.idx as number)
  const maxProcessed = processedIdxs.length > 0 ? Math.max(...processedIdxs) : 0
  deletePipelineFrom(db, bookId, fromIdx)
  if (maxProcessed < fromIdx) {
    return { fromIdx, reprocessedTo: maxProcessed, results: [] }
  }
  const results = await processRange(
    db,
    bookId,
    fromIdx,
    maxProcessed,
    transports,
  )
  return { fromIdx, reprocessedTo: maxProcessed, results }
}
