// Block translation over an extracted book dir (docs/translation.md, T1+T2).
// LLM access only through the injected LlmTransport (ADR 0005): no network
// in tests. Manual blocks (hand-edited in <lang>/) are never overwritten.

import { existsSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import {
  type ChatResult,
  type LlmRequest,
  type LlmTransport,
  estimateTokens,
} from '../llm/client'
import { type BookJson, MARKER } from './book'
import { type Glossary, loadGlossary } from './glossary'
import { parseBlocks } from './render'
import {
  PROMPT_VERSION,
  type TranslationRow,
  getBlock,
  openStore,
  srcHashOf,
  upsertBlock,
} from './store'
import { validateBlock } from './validate'

export interface TranslateReport {
  translated: number
  skippedCached: number
  manual: number
  failed: { id: string; error: string }[]
  calls: number
  promptTokens: number
  completionTokens: number
}

export interface TranslateOpts {
  /** only this md file name (e.g. `001-title.md`) */
  onlyFile?: string
  /** re-translate `auto` blocks even when cached; never overrides manual */
  force?: boolean
  chunkEstTokens?: number
  prevTailBlocks?: number
  glossary?: Glossary
  promptVersion?: string
}

interface TailEntry {
  id: string
  src: string
  dst: string
}

const SYSTEM_PROMPT = [
  '[translate-blocks]',
  'You translate Markdown blocks from the source language to the target language.',
  'Return JSON only: {"blocks":{"0001":"..."}} with exactly the block ids given.',
  'Keep all inline markup, links, images and raw HTML tags exactly as in the source:',
  'same `*`, `_`, `](`, `![` counts and same tags in the same order.',
  'Never add or echo block markers such as <!-- b:0001 -->.',
  'Apply the glossary entries (source name -> fixed translation) exactly.',
  'Never translate the do-not-translate names; copy them verbatim.',
].join('\n')

function parseBlocksJson(content: string): Map<string, string> {
  const stripped = content
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/, '')
  const data = JSON.parse(stripped) as { blocks?: Record<string, unknown> }
  if (!data || typeof data !== 'object' || !data.blocks) {
    throw new Error('model reply has no "blocks" object')
  }
  const out = new Map<string, string>()
  for (const [id, value] of Object.entries(data.blocks)) {
    if (typeof value !== 'string') {
      throw new Error(`block ${id} is not a string`)
    }
    out.set(id, value)
  }
  return out
}

function buildRequest(
  chunk: Map<string, string>,
  tail: TailEntry[],
  glossary: Glossary,
  srcLang: string,
  dstLang: string,
): LlmRequest {
  const user = [
    `Translate from ${srcLang} to ${dstLang}.`,
    `Glossary (JSON): ${JSON.stringify(Object.fromEntries(glossary.entries))}`,
    `Do not translate (JSON): ${JSON.stringify(glossary.doNotTranslate)}`,
    `Previous blocks (JSON): ${JSON.stringify(tail)}`,
    `Blocks to translate (JSON): ${JSON.stringify(Object.fromEntries(chunk))}`,
  ].join('\n')
  return {
    messages: [
      { role: 'system', content: SYSTEM_PROMPT },
      { role: 'user', content: user },
    ],
    temperature: 0,
    json: true,
  }
}

/** Rebuild a translated file: src template lines, block bodies replaced. */
function rebuildFile(srcMd: string, outputs: Map<string, string>): string {
  const lines = srcMd.replace(/\r\n/g, '\n').split('\n')
  const preamble: string[] = []
  const segments: { marker: string; id: string; body: string[] }[] = []
  let current: { marker: string; id: string; body: string[] } | null = null
  for (const line of lines) {
    const m = MARKER.exec(line)
    if (m) {
      current = { marker: line, id: m[1] as string, body: [] }
      segments.push(current)
    } else if (current) {
      ;(current.body as string[]).push(line)
    } else {
      preamble.push(line)
    }
  }
  const chunks = segments.map((seg) => {
    const body = outputs.get(seg.id) ?? seg.body.join('\n').replace(/\s+$/, '')
    return `${seg.marker}\n${body}`
  })
  const head = preamble.join('\n').trim()
  const text = `${head ? `${head}\n\n` : ''}${chunks.join('\n\n')}\n`
  return text
}

export async function translateBookDir(
  dir: string,
  lang: string,
  transport: LlmTransport,
  opts: TranslateOpts = {},
): Promise<TranslateReport> {
  const promptVersion = opts.promptVersion ?? PROMPT_VERSION
  const chunkEstTokens = opts.chunkEstTokens ?? 1500
  const prevTailBlocks = opts.prevTailBlocks ?? 1
  const force = opts.force ?? false
  const report: TranslateReport = {
    translated: 0,
    skippedCached: 0,
    manual: 0,
    failed: [],
    calls: 0,
    promptTokens: 0,
    completionTokens: 0,
  }

  const book = (await Bun.file(join(dir, 'book.json')).json()) as BookJson
  const glossary = opts.glossary ?? (await loadGlossary(dir))
  const files = book.files
    .map((f) => f.md)
    .filter((md) => !opts.onlyFile || md === opts.onlyFile)
  if (opts.onlyFile && !book.files.some((f) => f.md === opts.onlyFile)) {
    throw new Error(`unknown file in book.json: ${opts.onlyFile}`)
  }

  const store = openStore(dir)
  const tailHistory: TailEntry[] = []
  try {
    for (const file of files) {
      const srcMd = await Bun.file(join(dir, 'src', file)).text()
      const srcBlocks = parseBlocks(srcMd)
      const dstPath = join(dir, lang, file)
      const existingBlocks = existsSync(dstPath)
        ? parseBlocks(await Bun.file(dstPath).text())
        : new Map<string, string>()

      const outputs = new Map<string, string>()
      const pending = new Map<string, string>()

      // Classify every non-empty block: manual / cached / to translate.
      for (const [id, srcBody] of srcBlocks) {
        if (srcBody.trim() === '') {
          outputs.set(id, srcBody)
          continue
        }
        const srcHash = srcHashOf(srcBody)
        const existing = existingBlocks.get(id)
        const row: TranslationRow | null = getBlock(store, book.slug, lang, id)

        // Manual detection: the <lang> file differs from what the store
        // produced (`auto`/`failed` text) and from the source itself, or
        // there is no store row but the file block is a real edit.
        let isManual = row?.status === 'manual'
        if (
          existing !== undefined &&
          existing.trim() !== '' &&
          existing !== srcBody &&
          (row === null || existing !== row.text)
        ) {
          isManual = true
        }
        if (isManual && existing !== undefined) {
          if (!row || row.text !== existing || row.srcHash !== srcHash) {
            upsertBlock(store, {
              bookId: book.slug,
              lang,
              blockId: id,
              srcHash,
              text: existing,
              status: 'manual',
              promptVersion: row?.promptVersion ?? promptVersion,
            })
          }
          outputs.set(id, existing)
          report.manual++
          tailHistory.push({ id, src: srcBody, dst: existing })
          continue
        }
        if (isManual) {
          // manual row but the file block is gone: keep the stored text
          outputs.set(id, row?.text ?? srcBody)
          report.manual++
          tailHistory.push({ id, src: srcBody, dst: row?.text ?? srcBody })
          continue
        }

        if (
          !force &&
          row &&
          row.status === 'auto' &&
          row.srcHash === srcHash &&
          row.promptVersion === promptVersion
        ) {
          outputs.set(id, row.text)
          report.skippedCached++
          tailHistory.push({ id, src: srcBody, dst: row.text })
          continue
        }
        pending.set(id, srcBody)
      }

      // Chunk the pending blocks sequentially by estimated tokens.
      const chunks: Map<string, string>[] = []
      let chunk = new Map<string, string>()
      let chunkTokens = 0
      for (const [id, srcBody] of pending) {
        const est = estimateTokens(srcBody)
        if (chunk.size > 0 && chunkTokens + est > chunkEstTokens) {
          chunks.push(chunk)
          chunk = new Map()
          chunkTokens = 0
        }
        chunk.set(id, srcBody)
        chunkTokens += est
      }
      if (chunk.size > 0) chunks.push(chunk)

      const callTransport = async (
        req: LlmRequest,
      ): Promise<Map<string, string>> => {
        report.calls++
        const result: ChatResult = await transport(req)
        if (result.usage) {
          report.promptTokens += result.usage.promptTokens
          report.completionTokens += result.usage.completionTokens
        }
        return parseBlocksJson(result.content)
      }

      for (const oneChunk of chunks) {
        const tail =
          prevTailBlocks > 0 ? tailHistory.slice(-prevTailBlocks) : []
        const attempt = async (
          blocks: Map<string, string>,
        ): Promise<{
          ok: Map<string, string>
          errors: Map<string, string>
        }> => {
          const errors = new Map<string, string>()
          let dstBlocks: Map<string, string>
          try {
            dstBlocks = await callTransport(
              buildRequest(blocks, tail, glossary, book.lang, lang),
            )
          } catch (e) {
            const msg = e instanceof Error ? e.message : String(e)
            for (const id of blocks.keys()) errors.set(id, msg)
            return { ok: new Map(), errors }
          }
          const ok = new Map<string, string>()
          for (const [id, srcBody] of blocks) {
            const dst = dstBlocks.get(id)
            if (dst === undefined) {
              errors.set(id, 'missing block in reply')
              continue
            }
            const errs = validateBlock(srcBody, dst)
            if (errs.length > 0) errors.set(id, errs.join('; '))
            else ok.set(id, dst)
          }
          return { ok, errors }
        }

        const first = await attempt(oneChunk)
        const resolved = new Map(first.ok)
        let failing = first.errors
        if (failing.size > 0) {
          // Retry ONCE with only the failing blocks.
          const retryBlocks = new Map(
            [...failing.keys()].map((id) => [id, oneChunk.get(id) as string]),
          )
          const second = await attempt(retryBlocks)
          for (const [id, dst] of second.ok) resolved.set(id, dst)
          failing = second.errors
        }

        for (const [id, srcBody] of oneChunk) {
          const dst = resolved.get(id)
          const srcHash = srcHashOf(srcBody)
          if (dst !== undefined) {
            upsertBlock(store, {
              bookId: book.slug,
              lang,
              blockId: id,
              srcHash,
              text: dst,
              status: 'auto',
              promptVersion,
              error: null,
            })
            outputs.set(id, dst)
            report.translated++
            tailHistory.push({ id, src: srcBody, dst })
          } else {
            const error = failing.get(id) ?? 'translation failed'
            upsertBlock(store, {
              bookId: book.slug,
              lang,
              blockId: id,
              srcHash,
              text: srcBody,
              status: 'failed',
              promptVersion,
              error,
            })
            outputs.set(id, srcBody)
            report.failed.push({ id, error })
            tailHistory.push({ id, src: srcBody, dst: srcBody })
          }
        }
      }

      mkdirSync(join(dir, lang), { recursive: true })
      await Bun.write(dstPath, rebuildFile(srcMd, outputs))
    }
  } finally {
    store.close()
  }
  return report
}
