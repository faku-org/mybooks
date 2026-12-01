// EPUB -> Markdown (docs/translation.md, ADR 0004). One .md per spine
// document, every text block tagged `<!-- b:NNNN -->`, assets and CSS copied
// byte for byte, structure and attributes kept in book.json.
// Writes under data/translations/<slug>/ only. Never touches the canon DB.

import { mkdir } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { EpubError, dirOf, resolve } from '../ingest/epub'
import {
  type BookJson,
  type FileEntry,
  type ResourceEntry,
  type SNode,
  type TocItem,
  blockId,
  localHref,
  slugify,
} from './book'
import { INLINE_TAGS, type MdCtx, inlineToMd, rawBlockToMd } from './markdown'
import {
  type RawToc,
  metaText,
  readPackage,
  readToc,
  safeDecode,
  text,
} from './package'
import {
  type XEl,
  type XNode,
  child,
  parseDocument,
  serializeChildren,
  serializeXml,
  textContent,
} from './xml'

export interface ExtractResult {
  book: BookJson
  /** path relative to the book folder -> content */
  files: Map<string, string | Uint8Array>
  warnings: string[]
}

const RAW_BLOCK = new Set([
  'table',
  'aside',
  'pre',
  'form',
  'script',
  'style',
  'object',
  'iframe',
  'audio',
  'video',
  'canvas',
  'noscript',
])
const WARN_RAW = new Set(['table', 'aside'])
const HEADING = /^h([1-6])$/

interface Env {
  quote: number
  /** ordered flag per open list level */
  lists: boolean[]
}

interface Fx {
  next(): string
  chunks: string[]
  cx: MdCtx
  warn(msg: string): void
}

const isPhrasing = (n: XNode) => typeof n === 'string' || INLINE_TAGS.has(n.tag)
const blank = (n: XNode) => typeof n === 'string' && n.trim() === ''

function attrsOf(el: XEl): { a?: XEl['attrs'] } {
  return Object.keys(el.attrs).length > 0 ? { a: el.attrs } : {}
}

function formatBlock(
  tag: string,
  md: string,
  env: Env,
  idx: number | undefined,
): string {
  let lines = md.split('\n')
  const h = HEADING.exec(tag)
  if (h) {
    lines = [`${'#'.repeat(Number(h[1]))} ${md}`]
  } else if (tag === 'li') {
    const indent = '  '.repeat(Math.max(0, env.lists.length - 1))
    const ordered = env.lists[env.lists.length - 1]
    const marker = ordered ? `${idx ?? 1}. ` : '- '
    lines = lines.map((l, i) =>
      i === 0 ? `${indent}${marker}${l}` : `${indent}  ${l}`,
    )
  }
  const q = '> '.repeat(env.quote)
  return lines.map((l) => `${q}${l}`).join('\n')
}

function leaf(
  tag: string,
  el: XEl | null,
  children: XNode[],
  env: Env,
  fx: Fx,
  opts: { dropEmpty?: boolean; idx?: number } = {},
): SNode | null {
  const md = inlineToMd(children, { ...fx.cx, heading: HEADING.test(tag) })
  if (md === '' && opts.dropEmpty) return null
  const b = fx.next()
  fx.chunks.push(`<!-- b:${b} -->\n${formatBlock(tag, md, env, opts.idx)}`)
  return { t: 'leaf', tag, ...(el ? attrsOf(el) : {}), b }
}

function rawLeaf(el: XEl, fx: Fx): SNode {
  const b = fx.next()
  fx.chunks.push(`<!-- b:${b} -->\n${rawBlockToMd(el, fx.cx)}`)
  if (WARN_RAW.has(el.tag)) {
    fx.warn(`b:${b} <${el.tag}> kept as raw HTML block`)
  }
  return { t: 'raw', b }
}

function walk(children: XNode[], env: Env, fx: Fx): SNode[] {
  const out: SNode[] = []
  let run: XNode[] = []
  const flush = () => {
    if (run.some((n) => !blank(n))) {
      const l = leaf('', null, run, env, fx, { dropEmpty: true })
      if (l) {
        out.push(l)
      } else {
        // only line breaks: inlineToMd strips them, keep one as raw HTML
        const b = fx.next()
        fx.chunks.push(`<!-- b:${b} -->\n<br/>`)
        out.push({ t: 'raw', b })
      }
    }
    run = []
  }
  for (const n of children) {
    if (isPhrasing(n)) {
      run.push(n)
    } else {
      flush()
      out.push(...blockEl(n as XEl, env, fx))
    }
  }
  flush()
  return out
}

function blockEl(el: XEl, env: Env, fx: Fx): SNode[] {
  if (el.tag === 'hr') {
    const b = fx.next()
    fx.chunks.push(`<!-- b:${b} -->\n---`)
    return [{ t: 'leaf', tag: 'hr', ...attrsOf(el), b }]
  }
  if (RAW_BLOCK.has(el.tag)) return [rawLeaf(el, fx)]
  if (el.tag === 'ul' || el.tag === 'ol') return listEl(el, env, fx)
  if (el.children.every(isPhrasing)) {
    const l = leaf(el.tag, el, el.children, env, fx)
    return l ? [l] : []
  }
  const env2 = el.tag === 'blockquote' ? { ...env, quote: env.quote + 1 } : env
  return [
    { t: 'el', tag: el.tag, ...attrsOf(el), c: walk(el.children, env2, fx) },
  ]
}

interface LiParts {
  li: XEl
  before: XNode[]
  lists: XEl[]
}

/** null when the item has structure Markdown lists cannot express. */
function splitLi(li: XEl): LiParts | null {
  const at = li.children.findIndex(
    (c) => typeof c !== 'string' && (c.tag === 'ul' || c.tag === 'ol'),
  )
  const before = at < 0 ? li.children : li.children.slice(0, at)
  const after = at < 0 ? [] : li.children.slice(at)
  if (!before.every(isPhrasing)) return null
  const lists: XEl[] = []
  for (const n of after) {
    if (blank(n)) continue
    if (typeof n === 'string' || (n.tag !== 'ul' && n.tag !== 'ol')) return null
    lists.push(n)
  }
  return { li, before, lists }
}

function listEl(el: XEl, env: Env, fx: Fx): SNode[] {
  const items = el.children.filter((c) => !blank(c))
  const parts: LiParts[] = []
  for (const it of items) {
    const p = typeof it !== 'string' && it.tag === 'li' ? splitLi(it) : null
    if (!p) {
      fx.warn(`<${el.tag}> list kept as raw HTML block (non-inline item)`)
      return [rawLeaf(el, fx)]
    }
    parts.push(p)
  }
  const env2: Env = { ...env, lists: [...env.lists, el.tag === 'ol'] }
  const nodes = parts.map((p, k) => {
    const l = leaf('li', p.li, p.before, env2, fx, { idx: k + 1 }) as Extract<
      SNode,
      { t: 'leaf' }
    >
    const nested = p.lists.flatMap((n) => listEl(n, env2, fx))
    return nested.length > 0 ? { ...l, c: nested } : l
  })
  return [{ t: 'el', tag: el.tag, ...attrsOf(el), c: nodes }]
}

function docTitle(html: XEl, body: XEl | undefined, fallback: string): string {
  const t = child(child(html, 'head') ?? html, 'title')
  const fromTitle = t ? textContent(t).replace(/\s+/g, ' ').trim() : ''
  if (fromTitle) return fromTitle
  const find = (n: XNode): XEl | null => {
    if (typeof n === 'string') return null
    if (HEADING.test(n.tag)) return n
    for (const c of n.children) {
      const r = find(c)
      if (r) return r
    }
    return null
  }
  const h = body ? find(body) : null
  const fromHeading = h ? textContent(h).replace(/\s+/g, ' ').trim() : ''
  return fromHeading || fallback
}

const isHtml = (type: string) => type.includes('html')

export function extractEpub(
  bytes: Uint8Array,
  opts: { slug?: string } = {},
): ExtractResult {
  const sha256 = new Bun.CryptoHasher('sha256').update(bytes).digest('hex')
  const pkg = readPackage(bytes)
  const base = dirOf(pkg.opfPath)
  const warnings: string[] = []
  const warn = (m: string) => warnings.push(m)

  const byId = new Map(pkg.manifest.map((m) => [m.id, m]))
  const spine = pkg.spine
    .map((s) => ({ item: byId.get(s.idref), linear: s.linear }))
    .filter((s) => s.item && isHtml(s.item.type))
  if (spine.length === 0) throw new EpubError('EPUB has no spine documents')
  const docPaths = new Set(spine.map((s) => s.item?.path))

  // resources: everything in the manifest that is not a spine doc / nav / ncx
  const resources: ResourceEntry[] = []
  const files = new Map<string, string | Uint8Array>()
  const resByPath = new Map<string, string>()
  for (const m of pkg.manifest) {
    if (docPaths.has(m.path)) continue
    if (m.props.includes('nav') || m.path === pkg.ncxPath) continue
    const data = pkg.files[m.path]
    if (!data) {
      warn(`manifest item ${m.id} (${m.path}) is not in the zip, skipped`)
      continue
    }
    if (isHtml(m.type))
      warn(`${m.path}: HTML outside the spine kept as a plain asset`)
    const rel = m.path.startsWith(base)
      ? m.path.slice(base.length)
      : `_ext/${m.path}`
    const dir = m.type === 'text/css' ? 'css' : 'assets'
    const local = `${dir}/${rel}`
    resources.push({
      id: m.id,
      local,
      mediaType: m.type,
      ...(m.props.length > 0 ? { properties: m.props.join(' ') } : {}),
    })
    resByPath.set(m.path, local)
    files.set(local, data)
  }

  // parse every spine doc first: Markdown file names carry the title
  const parsed = spine.map((s, i) => {
    const item = s.item as NonNullable<typeof s.item>
    const html = parseDocument(text(pkg.files, item.path))
    const body = child(html, 'body')
    const stem = item.path.replace(/^.*\//, '').replace(/\.[^.]+$/, '')
    const title = docTitle(html, body, stem)
    const name = (slugify(title) || slugify(stem) || 'doc').slice(0, 40)
    const md = `${String(i + 1).padStart(3, '0')}-${name.replace(/-$/, '')}.md`
    return { item, linear: s.linear, html, body, title, md }
  })
  const docByPath = new Map(parsed.map((d) => [d.item.path, d.md]))

  function mapHref(from: string, value: string): string {
    if (value === '' || value.startsWith('#')) return value
    if (/^[a-z][a-z0-9+.-]*:/i.test(value) || value.startsWith('//'))
      return value
    const hash = value.indexOf('#')
    const pathPart = hash < 0 ? value : value.slice(0, hash)
    const frag = hash < 0 ? '' : value.slice(hash)
    const abs = resolve(dirOf(from), safeDecode(pathPart.split('?')[0] ?? ''))
    const doc = docByPath.get(abs)
    if (doc) return `${doc}${frag}`
    const res = resByPath.get(abs)
    if (res) return `${localHref(res)}${frag}`
    warn(`${from}: link not found in the package: ${value}`)
    return value
  }

  let blocks = 0
  const entries: FileEntry[] = []
  for (const d of parsed) {
    const from = d.item.path
    const fx: Fx = {
      next: () => blockId(++blocks),
      chunks: [],
      cx: {
        rewrite: (v) => mapHref(from, v),
        warn: (m) => warn(`${d.md}: ${m}`),
      },
      warn: (m) => warn(`${d.md}: ${m}`),
    }
    const skeleton = d.body
      ? walk(d.body.children, { quote: 0, lists: [] }, fx)
      : []
    const head = child(d.html, 'head')
    const props = d.item.props.filter((p) => p !== 'nav')
    entries.push({
      id: d.item.id,
      href: from,
      md: d.md,
      title: d.title,
      mediaType: d.item.type,
      ...(props.length > 0 ? { properties: props.join(' ') } : {}),
      linear: d.linear,
      htmlAttrs: d.html.attrs,
      headXml: head
        ? serializeChildren(head, (_el, _n, v) => mapHref(from, v))
        : '',
      bodyAttrs: d.body?.attrs ?? {},
      skeleton,
    })
    files.set(
      `src/${d.md}`,
      fx.chunks.length > 0 ? `${fx.chunks.join('\n\n')}\n` : '',
    )
  }

  // CSS that points at other files must keep the same geometry
  for (const r of resources) {
    if (r.mediaType !== 'text/css') continue
    const css = new TextDecoder().decode(files.get(r.local) as Uint8Array)
    for (const m of css.matchAll(/url\(\s*(['"]?)([^)'"]+)\1\s*\)/g)) {
      const u = m[2] ?? ''
      if (/^(data:|https?:|#)/i.test(u)) continue
      warn(
        `${r.local}: url(${u}) is relative; check it still resolves after the layout move`,
      )
    }
  }

  // metadata
  const meta: string[] = []
  let modified: string | null = null
  let identifier = ''
  const identEl =
    pkg.metadata.find(
      (m) => m.tag === 'dc:identifier' && m.attrs.id === pkg.uid,
    ) ?? pkg.metadata.find((m) => m.tag === 'dc:identifier')
  for (const el of pkg.metadata) {
    if (el.tag === 'dc:language') continue
    if (el.tag === 'meta' && el.attrs.property === 'dcterms:modified') {
      modified = textContent(el).trim()
      continue
    }
    if (el === identEl) {
      identifier = textContent(el).trim()
      continue
    }
    const attrs = Object.fromEntries(
      Object.entries(el.attrs).filter(([k]) => !k.startsWith('opf:')),
    )
    meta.push(serializeXml({ ...el, attrs }))
  }
  const title = metaText(pkg, 'dc:title') ?? 'Untitled'
  const slug = opts.slug ?? (slugify(title) || 'book')

  // table of contents
  const rawToc = readToc(pkg)
  const mapToc = (items: RawToc[], from: string): TocItem[] =>
    items.map((t) => ({
      title: t.title,
      href: t.href ? mapHref(from, t.href) : '',
      ...(t.children.length > 0 ? { children: mapToc(t.children, from) } : {}),
    }))
  const toc: TocItem[] = rawToc
    ? mapToc(rawToc.items, rawToc.from)
    : entries.map((e) => ({ title: e.title, href: e.md }))

  const book: BookJson = {
    version: 1,
    slug,
    title,
    author: metaText(pkg, 'dc:creator'),
    lang: metaText(pkg, 'dc:language') ?? 'und',
    identifier: identifier || `urn:sha256:${sha256}`,
    identifierId: identEl?.attrs.id ?? 'bookid',
    modified:
      modified && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/.test(modified)
        ? modified
        : new Date().toISOString().replace(/\.\d+Z$/, 'Z'),
    ...(pkg.prefix ? { prefix: pkg.prefix } : {}),
    meta,
    sha256,
    files: entries,
    resources,
    toc,
    blocks,
  }
  files.set('book.json', `${JSON.stringify(book, null, 2)}\n`)
  return { book, files, warnings }
}

export async function writeExtract(
  dir: string,
  result: ExtractResult,
): Promise<void> {
  for (const [rel, content] of result.files) {
    const path = join(dir, rel)
    await mkdir(dirname(path), { recursive: true })
    await Bun.write(path, content)
  }
}
