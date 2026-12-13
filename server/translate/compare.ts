// Structural diff between a source EPUB and the one rendered from its
// Markdown (T0 exit check). Normalized text, tag histogram, ids, links,
// resource bytes, metadata and table of contents, per spine document.

import { dirOf, resolve } from '../ingest/epub'
import { INLINE_TAGS } from './markdown'
import { type RawToc, readPackage, readToc, safeDecode, text } from './package'
import { type XEl, type XNode, child, parseDocument, textContent } from './xml'

export interface DocDiff {
  doc: string
  textEqual: boolean
  /** first divergence (context) when the text differs */
  textAt?: string
  tags: string[]
  ids: string[]
  links: string[]
}

export interface Compare {
  docs: number
  docDiffs: DocDiff[]
  resources: {
    total: number
    identical: number
    different: string[]
    missing: string[]
  }
  meta: string[]
  toc: string[]
  spine: string[]
  ok: boolean
}

const norm = (s: string) => s.replace(/\s+/g, ' ').trim()

/** Text with <br/> and block boundaries counted as whitespace. */
function plain(n: XNode): string {
  if (typeof n === 'string') return n
  if (n.tag === 'br') return ' '
  const inner = n.children.map(plain).join('')
  return INLINE_TAGS.has(n.tag) ? inner : ` ${inner} `
}
const LINK_ATTRS = ['href', 'src', 'xlink:href']
const ABSOLUTE = /^[a-z][a-z0-9+.-]*:/i

function walk(n: XNode, f: (e: XEl) => void): void {
  if (typeof n === 'string') return
  f(n)
  for (const c of n.children) walk(c, f)
}

function hist(root: XEl): Map<string, number> {
  const m = new Map<string, number>()
  walk(root, (e) => m.set(e.tag, (m.get(e.tag) ?? 0) + 1))
  return m
}

/** href -> absolute zip path (+ fragment), mapped through `map` when given. */
function target(base: string, href: string, map?: Map<string, string>): string {
  if (href === '' || href.startsWith('#') || ABSOLUTE.test(href)) return href
  const h = href.indexOf('#')
  const p = safeDecode((h < 0 ? href : href.slice(0, h)).split('?')[0] ?? '')
  const abs = resolve(dirOf(base), p)
  return `${map?.get(abs) ?? abs}${h < 0 ? '' : href.slice(h)}`
}

function collect(
  root: XEl,
  base: string,
  map?: Map<string, string>,
): { ids: string[]; links: string[] } {
  const ids: string[] = []
  const links: string[] = []
  walk(root, (e) => {
    if (e.attrs.id) ids.push(e.attrs.id)
    for (const k of LINK_ATTRS) {
      const v = e.attrs[k]
      if (v !== undefined) links.push(target(base, v, map))
    }
  })
  return { ids, links }
}

function flatToc(items: RawToc[], depth = 0): string[] {
  return items.flatMap((t) => [
    `${depth}:${t.title}`,
    ...flatToc(t.children, depth + 1),
  ])
}

function tocTargets(
  t: { from: string; items: RawToc[] },
  map?: Map<string, string>,
): string[] {
  const out: string[] = []
  const go = (items: RawToc[]) => {
    for (const it of items) {
      out.push(it.href ? target(t.from, it.href, map) : '')
      go(it.children)
    }
  }
  go(t.items)
  return out
}

export function compareEpubs(
  srcBytes: Uint8Array,
  outBytes: Uint8Array,
): Compare {
  const a = readPackage(srcBytes)
  const b = readPackage(outBytes)
  const byIdA = new Map(a.manifest.map((m) => [m.id, m]))
  const byIdB = new Map(b.manifest.map((m) => [m.id, m]))
  const html = (m: { type: string } | undefined) => m?.type.includes('html')

  const spA = a.spine.filter((s) => html(byIdA.get(s.idref)))
  const spB = b.spine.filter((s) => html(byIdB.get(s.idref)))
  const spine: string[] = []
  if (spA.length !== spB.length) {
    spine.push(`spine length ${spA.length} -> ${spB.length}`)
  }
  spA.forEach((s, i) => {
    const o = spB[i]
    if (!o) return
    if (o.idref !== s.idref) spine.push(`spine[${i}] ${s.idref} -> ${o.idref}`)
    if (o.linear !== s.linear) spine.push(`spine[${i}] linear differs`)
  })

  // source path -> rendered path, by manifest id
  const pathMap = new Map<string, string>()
  for (const m of a.manifest) {
    const o = byIdB.get(m.id)
    if (o) pathMap.set(m.path, o.path)
  }

  const docDiffs: DocDiff[] = []
  const n = Math.min(spA.length, spB.length)
  for (let i = 0; i < n; i++) {
    const da = byIdA.get(spA[i]?.idref ?? '')
    const db = byIdB.get(spB[i]?.idref ?? '')
    if (!da || !db) continue
    const ra = parseDocument(text(a.files, da.path))
    const rb = parseDocument(text(b.files, db.path))
    const ba = child(ra, 'body') ?? ra
    const bb = child(rb, 'body') ?? rb
    const ta = norm(plain(ba))
    const tb = norm(plain(bb))
    const d: DocDiff = {
      doc: da.path,
      textEqual: ta === tb,
      tags: [],
      ids: [],
      links: [],
    }
    if (ta !== tb) {
      let k = 0
      while (k < ta.length && ta[k] === tb[k]) k++
      const cut = (s: string) =>
        JSON.stringify(s.slice(Math.max(0, k - 30), k + 40))
      d.textAt = `@${k}: ${cut(ta)} vs ${cut(tb)}`
    }
    const ha = hist(ba)
    const hb = hist(bb)
    for (const t of new Set([...ha.keys(), ...hb.keys()])) {
      if ((ha.get(t) ?? 0) !== (hb.get(t) ?? 0)) {
        d.tags.push(`<${t}> ${ha.get(t) ?? 0} -> ${hb.get(t) ?? 0}`)
      }
    }
    const ca = collect(ba, da.path, pathMap)
    const cb = collect(bb, db.path)
    if (ca.ids.join('|') !== cb.ids.join('|')) {
      const sa = new Set(ca.ids)
      const sb = new Set(cb.ids)
      for (const id of ca.ids) if (!sb.has(id)) d.ids.push(`lost id ${id}`)
      for (const id of cb.ids) if (!sa.has(id)) d.ids.push(`new id ${id}`)
      if (d.ids.length === 0) d.ids.push('id order differs')
    }
    if (ca.links.join('|') !== cb.links.join('|')) {
      ca.links.forEach((l, k) => {
        if (l !== cb.links[k] && d.links.length < 5) {
          d.links.push(`${l} -> ${cb.links[k]}`)
        }
      })
      if (ca.links.length !== cb.links.length) {
        d.links.push(`count ${ca.links.length} -> ${cb.links.length}`)
      }
    }
    docDiffs.push(d)
  }

  const docPaths = new Set(spA.map((s) => byIdA.get(s.idref)?.path))
  const resources = {
    total: 0,
    identical: 0,
    different: [] as string[],
    missing: [] as string[],
  }
  for (const m of a.manifest) {
    if (docPaths.has(m.path) || m.props.includes('nav')) continue
    if (m.path === a.ncxPath) continue
    resources.total++
    const o = byIdB.get(m.id)
    const fa = a.files[m.path]
    const fb = o ? b.files[o.path] : undefined
    if (!fb) resources.missing.push(m.path)
    else if (fa && Buffer.compare(fa, fb) === 0) resources.identical++
    else resources.different.push(m.path)
  }

  const meta: string[] = []
  for (const tag of [
    'dc:title',
    'dc:creator',
    'dc:language',
    'dc:identifier',
  ]) {
    const va = a.metadata
      .filter((m) => m.tag === tag)
      .map(textContent)
      .map(norm)
    const vb = b.metadata
      .filter((m) => m.tag === tag)
      .map(textContent)
      .map(norm)
    if (va.join('|') !== vb.join('|')) {
      meta.push(`${tag}: ${va.join(';')} -> ${vb.join(';')}`)
    }
  }

  const toc: string[] = []
  const tA = readToc(a)
  const tB = readToc(b)
  if (!tA || !tB) {
    toc.push(`toc ${tA ? 'present' : 'absent'} -> ${tB ? 'present' : 'absent'}`)
  } else {
    const fa = flatToc(tA.items)
    const fb = flatToc(tB.items)
    if (fa.join('|') !== fb.join('|')) {
      toc.push(`toc entries ${fa.length} -> ${fb.length}, titles/levels differ`)
    }
    const xb = tocTargets(tB)
    tocTargets(tA, pathMap).forEach((x, k) => {
      if (x !== xb[k] && toc.length < 5) toc.push(`toc target ${x} -> ${xb[k]}`)
    })
  }

  const ok =
    docDiffs.every(
      (d) =>
        d.textEqual &&
        d.tags.length === 0 &&
        d.ids.length === 0 &&
        d.links.length === 0,
    ) &&
    resources.different.length === 0 &&
    resources.missing.length === 0 &&
    meta.length === 0 &&
    toc.length === 0 &&
    spine.length === 0
  return { docs: n, docDiffs, resources, meta, toc, spine, ok }
}
