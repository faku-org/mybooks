// EPUB (no DRM) → chapters in reading order. Chapters are cut at the table of
// contents anchors, not at file boundaries: many EPUBs split files by size.

import { unzipSync, strFromU8 } from 'fflate'
import { XMLParser } from 'fast-xml-parser'
import type { ChapterInput } from '../db/writes'

export class EpubError extends Error {}

export interface ParsedBook {
  title: string
  author: string | null
  sha256: string
  chapters: ChapterInput[]
}

type Token =
  | { t: 'text'; s: string }
  | { t: 'break' }
  | { t: 'anchor'; id: string }

const BLOCK = new Set([
  'p',
  'div',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'li',
  'blockquote',
  'br',
  'tr',
  'section',
  'header',
  'footer',
  'pre',
  'hr',
  'table',
  'ul',
  'ol',
])
const HIDDEN = new Set(['head', 'style', 'script', 'title'])
// Project Gutenberg header/footer and licence
const HIDDEN_CLASS = /(^|\s)pg-boilerplate(\s|$)/
const SKIP_TITLE =
  /gutenberg|licen[cs]e|^\s*cap[ií]tulos\s*:?\s*$|^\s*([ií]ndice|contenido|contents|table of contents)\s*$/i
const MIN_BODY_WORDS = 150

const NAMED: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
}

function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e: string) => {
    if (e[0] === '#') {
      const cp =
        e[1] === 'x' || e[1] === 'X'
          ? Number.parseInt(e.slice(2), 16)
          : Number.parseInt(e.slice(1), 10)
      return Number.isFinite(cp) ? String.fromCodePoint(cp) : m
    }
    return NAMED[e.toLowerCase()] ?? m
  })
}

const xml = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: '',
  removeNSPrefix: true,
  isArray: (name) =>
    [
      'item',
      'itemref',
      'navPoint',
      'li',
      'creator',
      'title',
      'rootfile',
    ].includes(name),
})

export function dirOf(path: string): string {
  const i = path.lastIndexOf('/')
  return i < 0 ? '' : path.slice(0, i + 1)
}

export function resolve(base: string, href: string): string {
  const parts = (base + href).split('/')
  const out: string[] = []
  for (const p of parts) {
    if (p === '..') out.pop()
    else if (p !== '.' && p !== '') out.push(p)
  }
  return out.join('/')
}

function textOf(v: unknown): string | null {
  if (typeof v === 'string') return v
  if (v && typeof v === 'object' && '#text' in v) return String(v['#text'])
  return null
}

async function tokenize(html: string): Promise<Token[]> {
  const tokens: Token[] = []
  let hidden = 0
  const rewriter = new HTMLRewriter()
    .on('*', {
      element(el) {
        const tag = el.tagName.toLowerCase()
        // XHTML "<div/>" has no end tag; onEndTag on it aborts the handlers
        const closes = !el.selfClosing && el.canHaveContent
        if (
          closes &&
          (HIDDEN.has(tag) || HIDDEN_CLASS.test(el.getAttribute('class') ?? ''))
        ) {
          hidden++
          el.onEndTag(() => {
            hidden--
          })
          return
        }
        const id = el.getAttribute('id')
        if (id && hidden === 0) tokens.push({ t: 'anchor', id })
        if (BLOCK.has(tag)) {
          tokens.push({ t: 'break' })
          if (closes) {
            el.onEndTag(() => {
              tokens.push({ t: 'break' })
            })
          }
        }
      },
    })
    .onDocument({
      text(chunk) {
        if (hidden === 0 && chunk.text) {
          tokens.push({ t: 'text', s: decodeEntities(chunk.text) })
        }
      },
    })
  await rewriter.transform(new Response(html)).text()
  return tokens
}

/** Joins tokens into text: paragraphs split by a blank line, spaces collapsed. */
function assemble(docs: { path: string; tokens: Token[] }[]): {
  text: string
  anchors: Map<string, number>
} {
  let text = ''
  let pendingBreak = false
  const anchors = new Map<string, number>()
  for (const doc of docs) {
    anchors.set(doc.path, text.length)
    pendingBreak = true
    for (const tok of doc.tokens) {
      if (tok.t === 'anchor') anchors.set(`${doc.path}#${tok.id}`, text.length)
      else if (tok.t === 'break') pendingBreak = true
      else {
        let s = tok.s.replace(/\s+/g, ' ')
        if (pendingBreak) {
          s = s.trimStart()
          if (s.length === 0) continue
          text = text.trimEnd()
          if (text.length > 0) text += '\n\n'
          pendingBreak = false
          // anchors recorded since the last text belong to this paragraph
          for (const [k, v] of anchors)
            if (v > text.length) anchors.set(k, text.length)
        } else if (text.endsWith(' ') && s.startsWith(' ')) {
          s = s.slice(1)
        }
        text += s
      }
    }
  }
  return { text, anchors }
}

interface TocEntry {
  title: string
  target: string
}

function flattenNcx(points: unknown[], out: TocEntry[]) {
  for (const p of points as Record<string, unknown>[]) {
    const label = p.navLabel as Record<string, unknown> | undefined
    const content = p.content as Record<string, string> | undefined
    const title = textOf(label?.text) ?? ''
    if (content?.src) out.push({ title: title.trim(), target: content.src })
    if (Array.isArray(p.navPoint)) flattenNcx(p.navPoint, out)
  }
}

async function tocFromNav(html: string): Promise<TocEntry[]> {
  const out: TocEntry[] = []
  let inToc = 0
  let current: TocEntry | null = null
  await new HTMLRewriter()
    .on('nav', {
      element(el) {
        const type = el.getAttribute('epub:type') ?? el.getAttribute('type')
        if (type === 'toc') {
          inToc++
          el.onEndTag(() => {
            inToc--
          })
        }
      },
    })
    .on('a', {
      element(el) {
        const href = el.getAttribute('href')
        if (inToc > 0 && href) {
          current = { title: '', target: href }
          out.push(current)
          el.onEndTag(() => {
            current = null
          })
        }
      },
      text(t) {
        if (current) current.title += decodeEntities(t.text)
      },
    })
    .transform(new Response(html))
    .text()
  return out.map((e) => ({ ...e, title: e.title.replace(/\s+/g, ' ').trim() }))
}

export async function parseEpub(
  bytes: Uint8Array,
  opts: { skip?: number[]; keep?: number[] } = {},
): Promise<ParsedBook> {
  const sha256 = new Bun.CryptoHasher('sha256').update(bytes).digest('hex')
  let files: Record<string, Uint8Array>
  try {
    files = unzipSync(bytes)
  } catch {
    throw new EpubError('not a zip: only DRM-free EPUB files are supported')
  }
  if (files['META-INF/encryption.xml'] || files['META-INF/rights.xml']) {
    throw new EpubError(
      'EPUB is DRM-protected: only DRM-free EPUB files are supported',
    )
  }
  const read = (path: string) => {
    const f = files[path]
    if (!f) throw new EpubError(`missing file in EPUB: ${path}`)
    return strFromU8(f)
  }

  const container = xml.parse(read('META-INF/container.xml'))
  const opfPath: string | undefined =
    container?.container?.rootfiles?.rootfile?.[0]?.['full-path']
  if (!opfPath) throw new EpubError('container.xml has no rootfile')
  const base = dirOf(opfPath)
  const opf = xml.parse(read(opfPath)).package

  const meta = opf.metadata ?? {}
  const title = textOf(meta.title?.[0])?.trim() ?? 'Untitled'
  const author = textOf(meta.creator?.[0])?.trim() ?? null

  const manifest = new Map<
    string,
    { href: string; type: string; props: string }
  >()
  for (const it of opf.manifest.item as Record<string, string>[]) {
    manifest.set(it.id ?? '', {
      href: resolve(base, decodeURIComponent(it.href ?? '')),
      type: it['media-type'] ?? '',
      props: it.properties ?? '',
    })
  }
  const spine = (opf.spine.itemref as Record<string, string>[])
    .filter((r) => r.linear !== 'no')
    .map((r) => manifest.get(r.idref ?? ''))
    .filter((m): m is { href: string; type: string; props: string } =>
      Boolean(m && m.type.includes('html')),
    )

  let toc: { entries: TocEntry[]; base: string } | null = null
  const nav = [...manifest.values()].find((m) =>
    m.props.split(' ').includes('nav'),
  )
  if (nav) {
    const entries = await tocFromNav(read(nav.href))
    if (entries.length > 0) toc = { entries, base: dirOf(nav.href) }
  }
  const ncxId: string | undefined = opf.spine.toc
  const ncx = ncxId ? manifest.get(ncxId) : undefined
  if (!toc && ncx) {
    const entries: TocEntry[] = []
    flattenNcx(xml.parse(read(ncx.href)).ncx?.navMap?.navPoint ?? [], entries)
    toc = { entries, base: dirOf(ncx.href) }
  }
  if (!toc || toc.entries.length === 0) {
    throw new EpubError('EPUB has no table of contents to split chapters')
  }

  const docs = await Promise.all(
    spine.map(async (s) => ({
      path: s.href,
      tokens: await tokenize(read(s.href)),
    })),
  )
  const { text, anchors } = assemble(docs)

  const cuts: { title: string; offset: number }[] = []
  for (const e of toc.entries) {
    const [file = '', frag] = e.target.split('#')
    const key =
      resolve(toc.base, decodeURIComponent(file)) + (frag ? `#${frag}` : '')
    const offset = anchors.get(key)
    if (offset !== undefined) cuts.push({ title: e.title, offset })
  }
  cuts.sort((a, b) => a.offset - b.offset)

  const chapters: ChapterInput[] = []
  let idx = 0
  for (let i = 0; i < cuts.length; i++) {
    const cut = cuts[i]
    if (!cut) continue
    const end = cuts[i + 1]?.offset ?? text.length
    const body = text.slice(cut.offset, end).trim()
    if (body.length === 0) continue
    const ord = chapters.length
    const words = body.split(/\s+/).length
    const skip = opts.keep?.includes(ord)
      ? false
      : opts.skip?.includes(ord) ||
        SKIP_TITLE.test(cut.title) ||
        words < MIN_BODY_WORDS
    chapters.push({
      ord,
      idx: skip ? null : ++idx,
      title: cut.title || null,
      text: body,
    })
  }
  if (idx === 0) throw new EpubError('no body chapters found')
  return { title, author, sha256, chapters }
}
