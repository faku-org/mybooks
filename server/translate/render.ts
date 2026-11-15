// Markdown + book.json + original CSS/assets -> EPUB 3 (docs/translation.md).
// The only link rewrite is `.md` -> `.xhtml`. The zip is reproducible: fixed
// mtime, `mimetype` first and stored.

import { join } from 'node:path'
import { type Zippable, strToU8, zipSync } from 'fflate'
import {
  type BookJson,
  type FileEntry,
  MARKER,
  type SNode,
  type TocItem,
  blockId,
  localHref,
} from './book'
import { MdError, mdToXhtml } from './markdown'
import { type Attrs, VOID, esc, escAttr } from './xml'

export interface RenderInput {
  book: BookJson
  /** directory name read for the Markdown: `src` or a target language */
  lang: string
  /** md file name -> Markdown text */
  md: Map<string, string>
  /** `assets/...` | `css/...` -> bytes */
  resources: Map<string, Uint8Array>
}

const XHTML_NS = 'http://www.w3.org/1999/xhtml'
const OPS_NS = 'http://www.idpf.org/2007/ops'
const ZIP_MTIME = new Date(2000, 0, 1)

/** Block id -> body text of one Markdown file. */
export function parseBlocks(md: string): Map<string, string> {
  const out = new Map<string, string>()
  let id: string | null = null
  let buf: string[] = []
  const close = () => {
    if (id !== null) out.set(id, buf.join('\n').replace(/\s+$/, ''))
    buf = []
  }
  for (const line of md.split('\n')) {
    const m = MARKER.exec(line.replace(/\r$/, ''))
    if (m) {
      close()
      id = blockId(Number(m[1]))
    } else if (id !== null) {
      buf.push(line.replace(/\r$/, ''))
    }
  }
  close()
  return out
}

function attrStr(a: Attrs | undefined): string {
  if (!a) return ''
  return Object.entries(a)
    .map(([k, v]) => ` ${k}="${escAttr(v)}"`)
    .join('')
}

/** Undo the block prefixes written by extract (quote, heading, list item). */
function unformat(tag: string, body: string): string {
  let lines = body.split('\n').map((l) => l.replace(/^(?:> ?)+/, ''))
  if (/^h[1-6]$/.test(tag)) {
    lines = lines.map((l, i) => (i === 0 ? l.replace(/^#{1,6}\s*/, '') : l))
  } else if (tag === 'li') {
    lines = lines.map((l, i) =>
      i === 0 ? l.replace(/^\s*(?:[-*+]|\d+\.)\s+/, '') : l.replace(/^ +/, ''),
    )
  }
  return lines.join('\n')
}

function renderNodes(
  nodes: SNode[],
  blocks: Map<string, string>,
  rewrite: (v: string) => string,
  where: string,
): string {
  const out: string[] = []
  for (const n of nodes) {
    if (n.t === 'el') {
      const inner = renderNodes(n.c, blocks, rewrite, where)
      out.push(
        n.c.length === 0
          ? `<${n.tag}${attrStr(n.a)}/>`
          : `<${n.tag}${attrStr(n.a)}>\n${inner}\n</${n.tag}>`,
      )
      continue
    }
    const body = blocks.get(n.b)
    if (body === undefined) {
      throw new MdError(`${where}: block ${n.b} is missing in the Markdown`)
    }
    if (n.t === 'raw') {
      out.push(mdToXhtml(body, rewrite))
      continue
    }
    if (n.tag === 'hr') {
      out.push(`<hr${attrStr(n.a)}/>`)
      continue
    }
    let inner: string
    try {
      inner = mdToXhtml(unformat(n.tag, body), rewrite)
    } catch (e) {
      throw new MdError(
        `${where} b:${n.b}: ${e instanceof Error ? e.message : String(e)}`,
      )
    }
    if (n.c) inner += `\n${renderNodes(n.c, blocks, rewrite, where)}`
    if (n.tag === '') out.push(inner)
    else if (VOID.has(n.tag)) out.push(`<${n.tag}${attrStr(n.a)}/>`)
    else out.push(`<${n.tag}${attrStr(n.a)}>${inner}</${n.tag}>`)
  }
  return out.join('\n')
}

function htmlAttrsFor(f: FileEntry, lang: string, srcLang: string): Attrs {
  const a: Attrs = { ...f.htmlAttrs }
  if (!a.xmlns) a.xmlns = XHTML_NS
  if (lang !== srcLang || a.lang || a['xml:lang']) {
    a['xml:lang'] = lang
    a.lang = lang
  }
  return a
}

function docXhtml(
  f: FileEntry,
  blocks: Map<string, string>,
  rewrite: (v: string) => string,
  lang: string,
  srcLang: string,
): string {
  const body = renderNodes(f.skeleton, blocks, rewrite, f.md)
  return (
    `<?xml version="1.0" encoding="utf-8"?>\n<!DOCTYPE html>\n` +
    `<html${attrStr(htmlAttrsFor(f, lang, srcLang))}>\n` +
    `<head>${f.headXml}</head>\n` +
    `<body${attrStr(f.bodyAttrs)}>\n${body}\n</body>\n</html>\n`
  )
}

export const xhtmlName = (md: string) => md.replace(/\.md$/, '.xhtml')

function navXhtml(
  book: BookJson,
  toc: TocItem[],
  lang: string,
  rewrite: (v: string) => string,
): string {
  const list = (items: TocItem[]): string =>
    `<ol>\n${items
      .map((t) => {
        const label = esc(t.title || '·')
        const head = t.href
          ? `<a href="${escAttr(rewrite(t.href))}">${label}</a>`
          : `<span>${label}</span>`
        const sub = t.children?.length ? `\n${list(t.children)}\n` : ''
        return `<li>${head}${sub}</li>`
      })
      .join('\n')}\n</ol>`
  return (
    `<?xml version="1.0" encoding="utf-8"?>\n<!DOCTYPE html>\n` +
    `<html xmlns="${XHTML_NS}" xmlns:epub="${OPS_NS}" lang="${escAttr(lang)}" xml:lang="${escAttr(lang)}">\n` +
    `<head><title>${esc(book.title)}</title></head>\n` +
    `<body>\n<nav epub:type="toc" id="toc">\n${list(toc)}\n</nav>\n</body>\n</html>\n`
  )
}

function uniqueId(base: string, taken: Set<string>): string {
  let id = base
  for (let i = 2; taken.has(id); i++) id = `${base}-${i}`
  return id
}

function opf(
  book: BookJson,
  lang: string,
  navId: string,
  title: string | null,
): string {
  const meta = [...book.meta]
  if (title !== null) {
    const at = meta.findIndex((m) => m.startsWith('<dc:title'))
    const t = `<dc:title>${esc(title)}</dc:title>`
    if (at >= 0) meta[at] = t
    else meta.unshift(t)
  } else if (!meta.some((m) => m.startsWith('<dc:title'))) {
    meta.unshift(`<dc:title>${esc(book.title)}</dc:title>`)
  }
  const items = [
    `<item id="${escAttr(navId)}" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>`,
    ...book.files.map(
      (f) =>
        `<item id="${escAttr(f.id)}" href="${escAttr(xhtmlName(localHref(f.md)))}" media-type="application/xhtml+xml"${
          f.properties ? ` properties="${escAttr(f.properties)}"` : ''
        }/>`,
    ),
    ...book.resources.map(
      (r) =>
        `<item id="${escAttr(r.id)}" href="${escAttr(localHref(r.local))}" media-type="${escAttr(r.mediaType)}"${
          r.properties ? ` properties="${escAttr(r.properties)}"` : ''
        }/>`,
    ),
  ]
  const spine = book.files.map(
    (f) =>
      `<itemref idref="${escAttr(f.id)}"${f.linear ? '' : ' linear="no"'}/>`,
  )
  const prefix = book.prefix ? ` prefix="${escAttr(book.prefix)}"` : ''
  return (
    `<?xml version="1.0" encoding="utf-8"?>\n` +
    `<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="${escAttr(book.identifierId)}" xml:lang="${escAttr(lang)}"${prefix}>\n` +
    `<metadata xmlns:dc="http://purl.org/dc/elements/1.1/">\n` +
    `<dc:identifier id="${escAttr(book.identifierId)}">${esc(book.identifier)}</dc:identifier>\n` +
    `${meta.join('\n')}\n` +
    `<dc:language>${esc(lang)}</dc:language>\n` +
    `<meta property="dcterms:modified">${esc(book.modified)}</meta>\n` +
    `</metadata>\n<manifest>\n${items.join('\n')}\n</manifest>\n` +
    `<spine>\n${spine.join('\n')}\n</spine>\n</package>\n`
  )
}

const CONTAINER =
  '<?xml version="1.0" encoding="utf-8"?>\n' +
  '<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">\n' +
  '<rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles>\n' +
  '</container>\n'

export function renderEpub(input: RenderInput): Uint8Array {
  const { book, md, resources } = input
  const lang = input.lang === 'src' ? book.lang : input.lang
  const names = new Set(book.files.map((f) => f.md))

  const rewrite = (v: string): string => {
    const m = /^([^#?]*)\.md((?:[#?].*)?)$/.exec(v)
    if (!m) return v
    let name = m[1] + '.md'
    try {
      name = decodeURIComponent(name)
    } catch {
      // keep as written
    }
    return names.has(name)
      ? `${localHref(name.replace(/\.md$/, ''))}.xhtml${m[2]}`
      : v
  }

  const entries: Zippable = {}
  entries.mimetype = [
    strToU8('application/epub+zip'),
    { level: 0, mtime: ZIP_MTIME },
  ]
  const put = (path: string, data: string | Uint8Array) => {
    entries[path] = [
      typeof data === 'string' ? strToU8(data) : data,
      { level: 6, mtime: ZIP_MTIME },
    ]
  }
  put('META-INF/container.xml', CONTAINER)

  for (const f of book.files) {
    const text = md.get(f.md)
    if (text === undefined) {
      throw new MdError(`${input.lang}/${f.md} is missing`)
    }
    put(
      `OEBPS/${xhtmlName(f.md)}`,
      docXhtml(f, parseBlocks(text), rewrite, lang, book.lang),
    )
  }
  for (const r of book.resources) {
    const data = resources.get(r.local)
    if (!data) throw new MdError(`resource ${r.local} is missing`)
    put(`OEBPS/${r.local}`, data)
  }

  const toc: TocItem[] =
    book.toc.length > 0
      ? book.toc
      : book.files.map((f) => ({ title: f.title, href: f.md }))
  put('OEBPS/nav.xhtml', navXhtml(book, toc, lang, rewrite))
  const navId = uniqueId(
    'nav',
    new Set([
      ...book.files.map((f) => f.id),
      ...book.resources.map((r) => r.id),
    ]),
  )
  put('OEBPS/content.opf', opf(book, lang, navId, null))
  return zipSync(entries, { mtime: ZIP_MTIME })
}

/** Reads `<dir>/book.json`, `<dir>/<lang>/*.md`, `<dir>/css|assets`. */
export async function renderDir(
  dir: string,
  lang = 'src',
): Promise<{ bytes: Uint8Array; book: BookJson; name: string }> {
  const book = (await Bun.file(join(dir, 'book.json')).json()) as BookJson
  const md = new Map<string, string>()
  for (const f of book.files) {
    const file = Bun.file(join(dir, lang, f.md))
    if (!(await file.exists())) throw new MdError(`${lang}/${f.md} is missing`)
    md.set(f.md, await file.text())
  }
  const resources = new Map<string, Uint8Array>()
  for (const r of book.resources) {
    resources.set(
      r.local,
      new Uint8Array(await Bun.file(join(dir, r.local)).arrayBuffer()),
    )
  }
  const bytes = renderEpub({ book, lang, md, resources })
  return { bytes, book, name: `${book.slug}.${lang}.epub` }
}
